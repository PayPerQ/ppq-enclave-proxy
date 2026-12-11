#!/usr/bin/env python3
"""Detect the ways the enclave, its published record, and what clients are told
can silently disagree.

WHY THIS EXISTS
---------------
Over 2026-09-02/03 there were four separate drifts, and every one was found by a
person happening to look:

  * the enclave swapped while the frontend pin stayed stale for 35 minutes;
  * preview/staging pinned fc23c3b9 -- three releases behind -- for days;
  * b0d2d76c was built and attested and then simply never deployed;
  * e9d01f90 sat in accepted_pcr0 for ~11 hours after its rollover ended,
    which is a retired image still being accepted.

Each was cheap to fix and invisible until noticed. Before the build pipeline
started working (#31, #40) drift was permanent and expected; now that rotation
is routine, the gap between "a measurement exists" and "it is deployed and
served" is the thing most likely to go quietly wrong.

Exits non-zero when anything disagrees, so a scheduled run turns red rather
than needing a human to read it.
"""

from __future__ import annotations

import json
import re
import ssl
import socket
import subprocess
import time
import sys
import urllib.request
from datetime import datetime, timezone

PUBLISHED = "attestation/published-pcr.json"
PIN_URL = "https://ppq.ai/api/enclave-pin"
ENCLAVE_HOST = "enclave.ppq.ai"
INSTANCE_ID = "i-0609bf23c4b57a48e"

# Everything that feeds the image is measured; a change to any of it moves PCR0.
# That is every path the Dockerfile COPYs from the build context, the Dockerfile
# itself (base digests, apt snapshot, build steps), the build context's ignore
# file, and the script that flattens the image and runs nitro-cli. Kept in step
# with enclave-build.yml's `paths:` filter, and ENFORCED below
# (measured_paths_self_check): the Oct 17-19 security reports (Keyzo) showed
# this list had fallen four entries behind the Dockerfile — enclave/attest/,
# enclave/kmstool/ and scripts/build-enclave.sh all move PCR0, and a change to
# any of them would have shipped a measurement the published value does not
# match while this check reported "no measured-path changes".
MEASURED = (
    "enclave/src/",
    "enclave/boot.sh",
    "enclave/Dockerfile",
    "enclave/.dockerignore",
    "enclave/package.json",
    "enclave/package-lock.json",
    "enclave/attest/",
    "enclave/kmstool/",
    "scripts/build-enclave.sh",
)
DOCKERFILE = "enclave/Dockerfile"
# The Dockerfile's build context, as a repo-relative prefix: COPY sources are
# resolved against it.
DOCKER_CONTEXT = "enclave/"
BUILD_WORKFLOW = ".github/workflows/enclave-build.yml"

CERT_WARN_DAYS = 21
# The build box fills up: a Docker image plus build cache per rebuild, on a 30GB
# root volume. On 2026-09-03 it hit 100% (42MB free), the build died, and
# because the workflow piped it to `tail` the failure was reported as success --
# production silently stayed a release behind. Free space is therefore a drift
# signal in its own right: below this, the NEXT rebuild is at risk, which also
# means there is no working path to an emergency rollback.
DISK_WARN_PCT = 80

problems: list[str] = []
notes: list[str] = []


def problem(msg: str) -> None:
    problems.append(msg)
    print(f"DRIFT: {msg}")


def ok(msg: str) -> None:
    print(f"ok:    {msg}")


def note(msg: str) -> None:
    notes.append(msg)
    print(f"note:  {msg}")


# A rotation pre-accepts before the cutover and publishes + prunes after the
# fleet refresh (both done by the Enclave release workflow), and the fleet
# refresh in between takes ~15 min. Inside that window
# the accept-list is legitimately two wide and main legitimately carries
# measured changes the running enclave does not — both are the rotation
# happening, not drift. Until 2026-09-10 the check reported them as drift
# anyway, which failed the 6-hourly run and emailed the owner for work that
# was already under way (#159, #168). Younger than this and they are notes;
# older and they are drift again, because a rotation that has not finished
# in a day is stuck, which IS the condition the check exists to catch.
ROLLOVER_GRACE_H = 24

# What deployed clients do with the record, and why it may hold `current`
# plus ONE other measurement and no more.
#
# The web app (PPQdotAI utils/app/enclavePin.ts, pinsFrom/normalizePins, as
# deployed before PayPerQ/PPQdotAI#3321):
#   1. keeps only the FIRST TWO valid, distinct entries of `accepted_pcr0`
#      (MAX_ACCEPTED_PINS = 2);
#   2. if that capped list does not contain `current`, REFUSES THE WHOLE
#      RECORD as self-inconsistent. /api/enclave-pin serves the same record
#      through the same function and is refused too, so the tab is left with
#      the single measurement inlined into its bundle at build time;
#   3. otherwise accepts `current` plus the one other entry of the capped list.
# utils/crypto/nitroVerify.mjs cuts the list to two again at the verifier
# (MAX_ACCEPTED_PCR0 = 2).
#
# The record lists newest first with `current` LAST. So a second pre-accept
# stacked on an unpublished one, accepted = [new2, new1, current], is capped
# to [new2, new1], which does not name `current`, and step 2 throws the whole
# published record away. Clients do not "keep two of the three": they stop
# reading the record at all. The rollover overlap is gone, and a tab attests
# only if its build-time pin happens to be what the fleet runs; every other
# tab fails with `pin_mismatch`. That happened three times: 2026-11-23/24 (up
# to five entries), 2026-11-26 and 2026-11-30.
#
# PPQdotAI#3321 raises the web client's bound to 8 and stops the refusal. The
# guard stays anyway: tabs loaded before that fix keep the behaviour above
# until they reload, and the single-measurement clients (the npm proxy reads
# `current.pcr0` only; client/verify.mjs, browser-verify.mjs and
# nitro-secure-fetch.mjs take one expected value) never honour a wider list.
CLIENT_MAX_PINS = 2
PCR0_RE = re.compile(r"^[0-9a-f]{96}$", re.IGNORECASE)
STACK_OVERRIDE_FLAG = "--allow-stacked"
STACK_OVERRIDE_LABEL = "allow-stacked-accept-list"


def _normalize_pins(values, cap: int | None = CLIENT_MAX_PINS) -> list[str]:
    """normalizePins: valid measurements, lowercased, de-duplicated, and cut to
    the first `cap` (None for no cap)."""
    out: list[str] = []
    for v in values:
        if not isinstance(v, str) or not PCR0_RE.match(v):
            continue
        v = v.lower()
        if v not in out:
            out.append(v)
        if cap is not None and len(out) == cap:
            break
    return out


def web_client_pins(current, accepted) -> list[str] | None:
    """What a deployed web client (before PPQdotAI#3321) accepts from the
    record, mirroring pinsFrom: None when it refuses the record outright and
    falls back to its build-time pin, otherwise `current` first plus at most
    one other measurement."""
    pin = _normalize_pins([current])
    if not pin:
        return None
    listed = _normalize_pins(accepted)
    if listed and pin[0] not in listed:
        return None
    return _normalize_pins([pin[0], *listed])


def record_refusal(current, accepted) -> tuple[str, str] | None:
    """None when deployed clients can use the record as written; otherwise
    (kind, text). A function of the file alone, so it can gate a pull request.

    kind "stacked": more than `current` plus one other measurement. The
    override applies to this one only.
    kind "unlisted": two wide or less, but the web client still refuses it,
    because `accepted_pcr0` does not name `current` (or `current` is not a
    measurement). Never legitimate, so not overridable.

    Order does not matter for a two-entry list: [new, cur] and [cur, new] both
    name `current` within the first two. Every step of a normal rotation
    passes: steady state ([cur]), pre-accept ([new, cur]), publish (current =
    new, with or without the outgoing entry still listed) and a swap of the
    pending entry ([new2, cur], as #541)."""
    short = lambda ps: ", ".join(p[:8] for p in ps) or "<none>"  # noqa: E731
    cur = _normalize_pins([current])
    everything = _normalize_pins([*cur, *accepted], cap=None)
    pins = web_client_pins(current, accepted)
    head = _normalize_pins(accepted)
    refused_text = (
        f"Deployed web clients read only the first {CLIENT_MAX_PINS} "
        f"`accepted_pcr0` entries ({short(head)}); `current` "
        f"({short(cur)}) is not among them, so they REFUSE THE WHOLE RECORD "
        "as self-inconsistent (/api/enclave-pin is refused the same way) and "
        "each tab falls back to the one measurement inlined at its build. "
        "There is no rollover overlap, and every tab whose build-time pin is "
        "not what the fleet runs fails with `pin_mismatch`"
    )
    # What no override waives comes first. Judged on the WHOLE list, not the
    # two entries a client reads: a stacked list names `current` last, and a
    # list that never names it must not pass as merely stacked.
    listed_anywhere = _normalize_pins(accepted, cap=None)
    if not cur:
        return ("unlisted", f"{PUBLISHED}: `current.pcr0` is not a 96-hex "
                "measurement; deployed clients refuse the record.")
    if listed_anywhere and cur[0] not in listed_anywhere:
        return (
            "unlisted",
            f"{PUBLISHED}: `accepted_pcr0` ({short(listed_anywhere)}) does not "
            f"list `current` ({short(cur)}) anywhere. Every client refuses the "
            "record as self-inconsistent.\n"
            "List `current` in `accepted_pcr0` (last, after the incoming "
            "measurement). There is no override for this.",
        )
    if len(everything) > CLIENT_MAX_PINS:
        if pins is None:
            effect = (
                refused_text
                + " for as long as the record stays like this (2026-11-23/24, "
                "2026-11-26, 2026-11-30)."
            )
        else:
            ignored = [p for p in everything if p not in pins]
            effect = (
                f"Deployed web clients read only the first {CLIENT_MAX_PINS} "
                f"`accepted_pcr0` entries: they accept {short(pins)} and "
                f"ignore {short(ignored)}. Listed current-last, as this "
                "record normally is, the same width makes them refuse the "
                "whole record."
            )
        return (
            "stacked",
            f"{PUBLISHED} lists {len(everything)} measurements "
            f"({short(everything)}); it may hold `current` plus one other.\n"
            + effect + "\n"
            "The npm proxy and the client/ verifiers pin one measurement and "
            "never honour a wider list either.\n"
            "Do not stack pre-accepts. Either publish the pending measurement "
            "first (make it `current`, prune the outgoing entry), or swap: "
            "replace the pending entry with the new one so the list is "
            "[incoming, current].\n"
            f"Deliberate exception: `{STACK_OVERRIDE_FLAG}` on the command "
            f"line, or the `{STACK_OVERRIDE_LABEL}` label on the pull request.",
        )
    if pins is None:
        if not cur:
            return ("unlisted", f"{PUBLISHED}: `current.pcr0` is not a 96-hex "
                    "measurement; deployed clients refuse the record.")
        return (
            "unlisted",
            f"{PUBLISHED}: `accepted_pcr0` does not list `current`.\n"
            + refused_text + ".\n"
            "List `current` in `accepted_pcr0` (last, after the incoming "
            "measurement). There is no override for this.",
        )
    return None


def check_record(path: str = PUBLISHED, allow_stacked: bool = False) -> int:
    """`--record-only`: validate the published record on its own — no AWS, no
    network — so it can gate the pull request that edits it. Exit status."""
    doc = json.load(open(path))
    current = doc["current"]["pcr0"]
    accepted = doc.get("accepted_pcr0", [])
    print(f"published current : {str(current)[:8]}")
    print(f"published accepted: {', '.join(str(p)[:8] for p in accepted) or '<none>'}")
    refusal = record_refusal(current, accepted)
    if refusal is None:
        print("ok:    deployed clients can use the record as written "
              "(`current` plus at most one other measurement, `current` listed)")
        return 0
    kind, text = refusal
    if kind == "stacked" and allow_stacked:
        print(f"WARNING (overridden by {STACK_OVERRIDE_FLAG}): {text}")
        return 0
    print(f"REFUSED: {text}")
    return 1


def hours_since_commit(rev_range: str | None, *paths: str) -> float | None:
    """Hours since the newest commit touching `paths` (within `rev_range` when
    given). None when git has no such commit or no history (shallow clone)."""
    try:
        args = ["git", "log", "-1", "--format=%ct"]
        if rev_range:
            args.append(rev_range)
        out = run(args + ["--", *paths]).strip()
        if not out:
            return None
        return (time.time() - int(out)) / 3600
    except Exception:  # noqa: BLE001
        return None


def run(cmd: list[str]) -> str:
    return subprocess.run(
        cmd, capture_output=True, text=True, check=True, timeout=180
    ).stdout.strip()


def is_measured(path: str, measured: tuple[str, ...] = MEASURED) -> bool:
    """Whether a repo-relative path falls under the measured set. Directory
    entries end in "/" and match as prefixes; file entries match exactly."""
    return any(
        path.startswith(m) if m.endswith("/") else path == m for m in measured
    )


def _context_relative(src: str) -> str:
    """A COPY source as a path relative to the build context root.

    Only an actual `./` prefix (repeated, as in `././x`) or leading slashes are
    removed. `str.lstrip("./")` was used here first and strips CHARACTERS, so
    `.src/` became `src/` and a hidden directory would have passed as the
    measured `src/` (CodeRabbit on #331)."""
    while src.startswith("./"):
        src = src[2:]
    return src.lstrip("/")


def dockerfile_copy_sources(text: str, context: str = DOCKER_CONTEXT) -> list[str]:
    """Repo-relative paths the Dockerfile COPYs/ADDs from the build context.

    `COPY --from=<stage>` copies come from an earlier stage, not the context,
    and are skipped; everything that stage used was itself COPY'd from the
    context by an earlier line, so it is covered there. The last operand is the
    destination. Flags (`--chown`, `--chmod`, `--link`) are dropped. A `./`
    or `/`-prefixed source is normalised to the context root.

    Both operand forms Docker accepts are read: the shell form (`COPY a b /d`)
    and the JSON form (`COPY ["a", "b", "/d"]`, the one that allows spaces in
    names). Instruction names are matched case-insensitively, as Docker does.
    An instruction this parser cannot read raises ValueError rather than
    returning no sources: a build input the check cannot see must fail the
    check, not pass it (CodeRabbit on #331)."""
    out: list[str] = []
    for raw in text.splitlines():
        line = raw.strip()
        m = re.match(r"^(COPY|ADD)\s+(.*)$", line, re.IGNORECASE)
        if not m:
            continue
        rest = m.group(2).strip()
        # Flags precede the operands in both forms.
        flags: list[str] = []
        while rest.startswith("--"):
            flag, _, rest = rest.partition(" ")
            flags.append(flag)
            rest = rest.strip()
        if any(f.startswith("--from=") for f in flags):
            continue
        if rest.startswith("["):
            try:
                operands = json.loads(rest)
            except ValueError as exc:
                raise ValueError(f"unparseable {m.group(1).upper()} operands: {line!r} ({exc})") from exc
            if not isinstance(operands, list) or not all(isinstance(o, str) for o in operands):
                raise ValueError(f"unparseable {m.group(1).upper()} operands: {line!r}")
        else:
            operands = rest.split()
        if len(operands) < 2:
            raise ValueError(f"{m.group(1).upper()} needs a source and a destination: {line!r}")
        for src in operands[:-1]:
            rel = "" if src in (".", "./") else _context_relative(src)
            # A bare "." copies the whole context; every tracked path under it
            # is then measured and only the context prefix can describe that.
            out.append(context + rel)
    return out


def workflow_measured_filters(text: str) -> list[str]:
    """The `paths:` filter of the build workflow's push trigger, each entry
    normalised to the MEASURED spelling (`enclave/src/**` -> `enclave/src/`).

    Parsed by shape rather than a YAML library so the script keeps its
    stdlib-only footprint: the block is the indented `- '...'` list that
    follows the first `paths:` key."""
    out: list[str] = []
    in_paths = False
    for raw in text.splitlines():
        if not in_paths:
            if raw.strip() == "paths:":
                in_paths = True
            continue
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if not line.startswith("- "):
            break
        entry = line[2:].strip().strip("'\"")
        if entry.endswith("/**"):
            entry = entry[: -len("**")]
        out.append(entry)
    return out


def measured_paths_self_check(
    measured: tuple[str, ...] = MEASURED,
    dockerfile: str = DOCKERFILE,
    workflow: str = BUILD_WORKFLOW,
) -> list[str]:
    """Paths that move PCR0 but that MEASURED would not flag.

    Two sources of truth are compared against the list: every COPY source in
    the Dockerfile (the image's inputs) and every `paths:` entry of the build
    workflow (what triggers a rebuild). A path in either but outside MEASURED
    means a change there would be built and published as a new PCR0 while
    this check kept reporting the deployed source as current -- exactly the
    gap the Oct 17-19 reports found. The workflow list is also checked the
    other way round: a MEASURED path that would not trigger a build is a gap
    too. Returns the offending paths, labelled by where they came from; empty
    when the list is complete."""
    gaps: list[str] = []
    try:
        with open(dockerfile) as fh:
            copy_sources = dockerfile_copy_sources(fh.read())
    except (OSError, ValueError) as exc:
        gaps.append(f"{dockerfile} unreadable: {exc}")
    else:
        for src in copy_sources:
            if not is_measured(src, measured):
                gaps.append(f"{src} (COPY'd by {dockerfile})")
    try:
        with open(workflow) as fh:
            filters = workflow_measured_filters(fh.read())
    except OSError as exc:
        gaps.append(f"{workflow} unreadable: {exc}")
    else:
        for entry in filters:
            if not is_measured(entry, measured) and not (
                entry.endswith("/") and any(m.startswith(entry) for m in measured)
            ):
                gaps.append(f"{entry} (build trigger in {workflow})")
        # The other direction: every MEASURED path must also trigger a rebuild,
        # or a push touching only that path ships nothing while this check
        # keeps calling the deployed source current (CodeRabbit on #331).
        for m in measured:
            if not is_measured(m, tuple(filters)):
                gaps.append(f"{m} (MEASURED but not a build trigger in {workflow})")
    return gaps


def deployed_pcr0() -> str | None:
    """PCR0 of the enclave actually running on the box, via SSM."""
    try:
        cid = run(
            [
                "aws", "ssm", "send-command",
                "--instance-ids", INSTANCE_ID,
                "--document-name", "AWS-RunShellScript",
                "--parameters", 'commands=["nitro-cli describe-enclaves"]',
                "--query", "Command.CommandId", "--output", "text",
            ]
        )
        subprocess.run(
            ["bash", "scripts/ci-ssm-wait.sh", cid, INSTANCE_ID],
            capture_output=True, timeout=300,
        )
        out = run(
            [
                "aws", "ssm", "get-command-invocation",
                "--command-id", cid, "--instance-id", INSTANCE_ID,
                "--query", "StandardOutputContent", "--output", "text",
            ]
        )
        enclaves = json.loads(out)
        if not enclaves:
            problem("no enclave is running on the box at all")
            return None
        e = enclaves[0]
        if e.get("State") != "RUNNING":
            problem(f"enclave state is {e.get('State')}, expected RUNNING")
        # --debug-mode zeroes every PCR, and a pinned client would reject an
        # all-zero measurement. Worth catching explicitly rather than as a
        # confusing mismatch.
        if e.get("Flags") != "NONE":
            problem(f"enclave Flags={e.get('Flags')}, expected NONE (debug zeroes PCRs)")
        return e["Measurements"]["PCR0"].lower()
    except Exception as exc:  # noqa: BLE001 - a check that dies is a drift report we lost
        problem(f"could not read the running enclave: {exc}")
        return None


SERVED_SAMPLES = 8


def served() -> list[dict]:
    """Sample the pin route several times, because instances disagree.

    The route caches per serverless instance, so one request only tells you what
    one warm instance happens to hold. Measured on the 2026-09-03 rollover:
    eight minutes after the publish merged, 11 of 12 consecutive requests were
    still served the previous measurement. Sampling once would have called that
    fine or broken depending purely on which instance answered.
    """
    out: list[dict] = []
    for _ in range(SERVED_SAMPLES):
        try:
            with urllib.request.urlopen(PIN_URL, timeout=30) as r:
                out.append(json.loads(r.read().decode()))
        except Exception as exc:  # noqa: BLE001
            problem(f"could not read {PIN_URL}: {exc}")
            return out
    return out


KMS_KEY_ID = "354fe7d0-1eb1-45bf-a581-3de8fe12d87a"
KMS_ALLOW_SID = "AllowDecryptOnlyFromAttestedEnclave"
KMS_CONDITION_KEY = "kms:RecipientAttestation:PCR0"
# {running, previous}. Wider than the client accept-list on purpose — the extra
# entry is the rollback target (see scripts/kms-pcr0-allow.py).
KMS_MAX_ALLOWED = 2


def kms_allowed_pcr0s() -> list[str] | None:
    """The measurements the provider-key CMK will decrypt for.

    Checked because it rotted for months without anyone noticing: on 2026-09-04
    it still named `4a237681…` and `fc23c3b9…` while production ran `fded2125`.
    Nothing exercised it -- the cutover sends plaintext secrets, so boot.sh
    never takes the KMS branch (#11) -- and nothing checked it, so a decrypt
    would simply have been denied the first time anyone relied on it.
    """
    try:
        raw = run(
            ["aws", "kms", "get-key-policy", "--key-id", KMS_KEY_ID,
             "--policy-name", "default", "--region", "us-east-1",
             "--query", "Policy", "--output", "text"]
        )
        policy = json.loads(raw)
        for s in policy.get("Statement", []):
            if s.get("Sid") != KMS_ALLOW_SID:
                continue
            for _op, kv in s.get("Condition", {}).items():
                if KMS_CONDITION_KEY in kv:
                    v = kv[KMS_CONDITION_KEY]
                    return [v.lower()] if isinstance(v, str) else [x.lower() for x in v]
        problem(f"CMK has no {KMS_ALLOW_SID} / {KMS_CONDITION_KEY} condition")
        return None
    except Exception as exc:  # noqa: BLE001
        note(f"could not read the provider-key CMK policy: {exc}")
        return None


def cert_days_left(host: str) -> int | None:
    try:
        ctx = ssl.create_default_context()
        with socket.create_connection((host, 443), timeout=20) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as ss:
                not_after = ss.getpeercert()["notAfter"]
        exp = datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z").replace(
            tzinfo=timezone.utc
        )
        return (exp - datetime.now(timezone.utc)).days
    except Exception as exc:  # noqa: BLE001
        problem(f"could not read the {host} certificate: {exc}")
        return None


def main() -> int:
    doc = json.load(open(PUBLISHED))
    current = doc["current"]["pcr0"].lower()
    accepted = [p.lower() for p in doc.get("accepted_pcr0", [])]
    src = doc["current"].get("source_commit")

    print(f"published current : {current}")
    print(f"published accepted: {len(accepted)} entr(y/ies)")
    print()

    # 1. Is what runs what we published?
    running = deployed_pcr0()
    if running:
        if running == current:
            ok("running enclave matches the published current measurement")
        elif running in accepted:
            note(
                "running enclave is accepted but is NOT `current` — mid-rollover, "
                "or a swap whose follow-up publish never landed"
            )
        else:
            problem(
                f"running enclave {running[:16]}… is not even in accepted_pcr0 — "
                "clients that verify attestation are falling back right now"
            )

    # 2. Is what clients are told what we published?
    samples = served()
    if samples:
        pins = {(x.get("pcr0") or "").lower() for x in samples}
        origins = {x.get("origin") for x in samples}

        # Instances that have not refreshed are the normal, transient state just
        # after a publish. Report it as its own condition rather than letting
        # whichever instance answered decide the verdict.
        if len(pins) > 1:
            note(
                f"instances disagree ({len(pins)} distinct pins across "
                f"{len(samples)} samples) — a publish is still propagating"
            )

        if current not in pins:
            problem(
                f"no sampled instance serves the published current "
                f"{current[:16]}… (saw: {', '.join(x[:16] + chr(8230) for x in pins)})"
            )
        elif len(pins) == 1:
            ok("served pin matches the published current measurement")

        # origin is the tell for "GitHub was unreachable and the stale
        # build-time constant is being served instead" — invisible otherwise.
        if origins != {"published"}:
            problem(
                f"origin values {sorted(map(str, origins))} — some instance is NOT "
                "reading the published record (env fallback or a stale copy)"
            )

        # The one that actually matters for users: whatever an instance serves,
        # it must accept the measurement the enclave is really running.
        if running:
            bad = [
                x for x in samples
                if running not in [p.lower() for p in (x.get("accepted") or [])]
            ]
            if bad:
                problem(
                    f"{len(bad)}/{len(samples)} sampled instances do not accept the "
                    "running measurement — clients hitting those fall back"
                )
            else:
                ok("every sampled instance accepts the running measurement")

    # 3. Has measured source moved since the deployed measurement was built?
    #
    # First: is MEASURED itself complete? The list is hand-maintained and the
    # Dockerfile is not; when the two disagree, step 3 answers the wrong
    # question with a confident "ok". Checked on every run so the gap is a red
    # run, not a report from a security researcher.
    gaps = measured_paths_self_check()
    if gaps:
        problem(
            "MEASURED in scripts/check-drift.py does not cover every build input: "
            + ", ".join(gaps)
        )
    else:
        ok("MEASURED covers every Dockerfile COPY source and build trigger path")

    #
    # The question is whether MAIN has moved past what is deployed, so the diff
    # ends at main and not at HEAD. Ending at HEAD made the answer depend on
    # whichever branch the check happened to be run from: on a feature branch
    # touching enclave/src/** it reported drift for work that had not landed
    # anywhere, and on a branch behind main it would miss real drift entirely.
    # Neither is the question being asked. CI checks out the pushed commit and
    # has no local `main`, so the fallback chain ends at HEAD.
    if src:
        try:
            tip = next(
                (
                    r
                    for r in ("origin/main", "main")
                    if subprocess.run(
                        ["git", "rev-parse", "--verify", "--quiet", r],
                        capture_output=True,
                    ).returncode
                    == 0
                ),
                "HEAD",
            )
            changed = run(["git", "diff", "--name-only", f"{src}..{tip}"]).splitlines()
            drifted = [f for f in changed if is_measured(f)]
            if drifted:
                age = hours_since_commit(f"{src}..{tip}", *MEASURED)
                if age is not None and age < ROLLOVER_GRACE_H:
                    note(
                        f"measured source changed on {tip} since {src} "
                        f"{age:.1f}h ago — rotation in progress; drift after "
                        f"{ROLLOVER_GRACE_H}h: " + ", ".join(drifted)
                    )
                else:
                    problem(
                        f"measured source changed on {tip} since {src} without a "
                        "cutover: " + ", ".join(drifted)
                    )
            else:
                ok(f"no measured-path changes on {tip} since {src}")
        except Exception as exc:  # noqa: BLE001
            note(f"could not diff measured paths against {src}: {exc}")

    # 4. Accept-list hygiene. An extra entry is only justified across a
    # rollover, and clients converge within the route's cache TTL — so
    # once the running enclave IS `current`, an extra entry means work is
    # outstanding either way.
    #
    # It deliberately does NOT say which. From this file alone a second entry
    # is indistinguishable between "retired, prune it" and "pre-accepted
    # incoming, cut over to it" — both are legitimate states and both need
    # action. Asserting the wrong one trains people to disbelieve the check,
    # which is worse than naming both.
    #
    # Before the width-over-time question: can deployed clients use the
    # record at all (see CLIENT_MAX_PINS)? Always drift, with no grace period
    # and whatever is running. A stacked record makes deployed web clients
    # discard the published record and fall back to each tab's build-time
    # pin, which this check cannot see — so there is no "running measurement
    # is still honoured" case to excuse it, and it takes effect within the
    # route's cache TTL. A deliberately overridden stack shows up here too;
    # that is the cost of the override, not a false alarm.
    refusal = record_refusal(doc["current"]["pcr0"], doc.get("accepted_pcr0", []))
    if refusal:
        problem("deployed clients cannot use the published record. " + refusal[1])

    if len(accepted) > 1 and running == current:
        extra = [p for p in accepted if p != current]
        age = hours_since_commit(None, PUBLISHED)
        if age is not None and age < ROLLOVER_GRACE_H:
            note(
                f"{len(extra)} measurement(s) accepted besides the running one "
                f"({', '.join(p[:16] + '…' for p in extra)}); accept-list changed "
                f"{age:.1f}h ago — rollover in progress; drift after {ROLLOVER_GRACE_H}h"
            )
        else:
            problem(
                f"{len(extra)} measurement(s) accepted besides the running one: "
                + ", ".join(p[:16] + "…" for p in extra)
                + " — either retired (prune) or pre-accepted (cut over); "
                "an accept-list should not sit wider than a rollover"
            )
    elif len(accepted) > 1:
        note(f"{len(accepted)} accepted measurements — a rollover appears to be in progress")
    else:
        ok("accept-list holds exactly the current measurement")

    # 4a. Does the provider-key CMK still admit what is running?
    #
    # This is the check whose absence let the allow-list name two dead
    # measurements for months. It is deliberately asserted against the RUNNING
    # enclave rather than `current`: the CMK gates a live boot-time decrypt, so
    # the question is whether the thing executing right now can get its keys,
    # not whether the published record agrees with itself.
    if running:
        kms_allowed = kms_allowed_pcr0s()
        if kms_allowed is not None:
            if running not in kms_allowed:
                problem(
                    f"the running measurement {running[:16]}… is NOT in the "
                    "provider-key CMK allow-list — a KMS-gated boot would be "
                    "denied its keys (allowed: "
                    + ", ".join(p[:16] + "…" for p in kms_allowed) + ")"
                )
            elif len(kms_allowed) > KMS_MAX_ALLOWED:
                problem(
                    f"CMK allows {len(kms_allowed)} measurements, expected at most "
                    f"{KMS_MAX_ALLOWED} ({{running, previous}}) — retired "
                    "measurements that can still decrypt are exactly the drift "
                    "this check exists to catch"
                )
            else:
                ok(
                    f"provider-key CMK admits the running measurement "
                    f"({len(kms_allowed)} allowed)"
                )

    # 4b. Can the box still build? A full disk breaks rebuilds silently, and a
    # box that cannot rebuild also cannot roll back.
    try:
        out = run(
            [
                "aws", "ssm", "send-command", "--instance-ids", INSTANCE_ID,
                "--document-name", "AWS-RunShellScript",
                "--parameters", 'commands=["df --output=pcent / | tail -1 | tr -dc 0-9"]',
                "--query", "Command.CommandId", "--output", "text",
            ]
        )
        subprocess.run(["bash", "scripts/ci-ssm-wait.sh", out, INSTANCE_ID],
                       capture_output=True, timeout=300)
        pct = run(
            [
                "aws", "ssm", "get-command-invocation", "--command-id", out,
                "--instance-id", INSTANCE_ID,
                "--query", "StandardOutputContent", "--output", "text",
            ]
        ).strip()
        used = int(pct)
        if used >= DISK_WARN_PCT:
            problem(
                f"build box root filesystem is {used}% full -- rebuilds will fail "
                "silently and there is no path to an emergency rollback "
                "(on the box: sudo bash scripts/ci-reclaim-build-box.sh)"
            )
        else:
            ok(f"build box disk {used}% used")
    except Exception as exc:  # noqa: BLE001
        note(f"could not read build box disk usage: {exc}")

    # 5. The cert has no renewal timer (README gap 3). Today a missed renewal is
    # a browser warning; once TLS terminates in-enclave (#52) it is a hard
    # outage for API clients with no fallback.
    days = cert_days_left(ENCLAVE_HOST)
    if days is not None:
        if days < CERT_WARN_DAYS:
            problem(f"{ENCLAVE_HOST} certificate expires in {days} days and renewal is manual")
        else:
            ok(f"{ENCLAVE_HOST} certificate has {days} days left")

    print()
    if problems:
        print(f"{len(problems)} drift(s) found")
        return 1
    print("no drift" + (f" ({len(notes)} note(s))" if notes else ""))
    return 0


if __name__ == "__main__":
    if "--record-only" in sys.argv[1:]:
        sys.exit(check_record(allow_stacked=STACK_OVERRIDE_FLAG in sys.argv[1:]))
    sys.exit(main())
