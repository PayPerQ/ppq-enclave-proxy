#!/usr/bin/env python3
"""Unit tests for the measured-path logic in check-drift.py.

Run from the repo root: `python3 -m unittest scripts/test_check_drift.py`.
Stdlib only, like the script. The rest of check-drift.py talks to AWS, the
enclave and GitHub and is exercised by the scheduled workflow, not here.

The gap these pin down (Oct 17-19 security reports, Keyzo): MEASURED listed
five paths while the Dockerfile measured four more, so a change to
enclave/attest/, enclave/kmstool/ or scripts/build-enclave.sh shipped a new
PCR0 that step 3 of the check would never have flagged.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)


def load():
    spec = importlib.util.spec_from_file_location(
        "check_drift", os.path.join(HERE, "check-drift.py")
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cd = load()

# The list the script carried before the fix, for the regression assertions.
OLD_MEASURED = (
    "enclave/src/",
    "enclave/boot.sh",
    "enclave/Dockerfile",
    "enclave/package.json",
    "enclave/package-lock.json",
)

# The four paths Keyzo's report named, each of which moves PCR0.
REPORTED_GAPS = (
    "enclave/attest/attest.go",
    "enclave/attest/go.mod",
    "enclave/kmstool/nsm-api-v0.4.0.Cargo.lock",
    "scripts/build-enclave.sh",
)


class IsMeasured(unittest.TestCase):
    def test_reported_gaps_are_now_measured(self):
        for path in REPORTED_GAPS:
            with self.subTest(path=path):
                self.assertFalse(cd.is_measured(path, OLD_MEASURED), "was not a gap?")
                self.assertTrue(cd.is_measured(path))

    def test_directory_entries_match_as_prefixes(self):
        self.assertTrue(cd.is_measured("enclave/src/server.mjs"))
        self.assertTrue(cd.is_measured("enclave/src/deep/er/file.mjs"))
        self.assertTrue(cd.is_measured("enclave/attest/go.sum"))

    def test_file_entries_match_exactly(self):
        self.assertTrue(cd.is_measured("enclave/boot.sh"))
        self.assertTrue(cd.is_measured("enclave/.dockerignore"))
        # The old `startswith` matched any path that merely began with a file
        # entry's name; a sibling like Dockerfile.bak is not measured.
        self.assertFalse(cd.is_measured("enclave/Dockerfile.bak"))
        self.assertFalse(cd.is_measured("enclave/boot.sh.orig"))

    def test_unmeasured_paths(self):
        for path in ("README.md", "enclave/test/x.test.mjs", "scripts/check-drift.py",
                     "attestation/published-pcr.json", ".github/workflows/enclave-build.yml"):
            with self.subTest(path=path):
                self.assertFalse(cd.is_measured(path))


class DockerfileCopySources(unittest.TestCase):
    def test_parses_context_copies_and_skips_stage_copies(self):
        text = """
FROM golang@sha256:abc AS attestbuilder
WORKDIR /attest
COPY attest/go.mod attest/go.sum ./
COPY attest/ ./
FROM node:22@sha256:def
COPY --chown=node:node package.json package-lock.json /app/
COPY ./src/ /app/src/
ADD boot.sh /app/boot.sh
COPY --from=attestbuilder /attest /app/attest
COPY --from=kmstoolbuilder --chmod=755 /usr/bin/kmstool_enclave_cli /usr/bin/kmstool_enclave_cli
"""
        self.assertEqual(
            cd.dockerfile_copy_sources(text),
            [
                "enclave/attest/go.mod",
                "enclave/attest/go.sum",
                "enclave/attest/",
                "enclave/package.json",
                "enclave/package-lock.json",
                "enclave/src/",
                "enclave/boot.sh",
            ],
        )

    def test_whole_context_copy_is_the_context_prefix(self):
        self.assertEqual(cd.dockerfile_copy_sources("COPY . /app/"), ["enclave/"])

    def test_instruction_names_are_case_insensitive(self):
        # Docker accepts `copy` and `Add`; a lowercase instruction must not
        # slip a build input past the coverage check.
        self.assertEqual(
            cd.dockerfile_copy_sources("copy src/ /app/src/\nAdd boot.sh /app/\n"),
            ["enclave/src/", "enclave/boot.sh"],
        )

    def test_json_form_operands(self):
        text = 'COPY ["attest/go.mod", "attest/go.sum", "./"]\nCOPY --chown=node:node ["src/", "/app/src/"]\n'
        self.assertEqual(
            cd.dockerfile_copy_sources(text),
            ["enclave/attest/go.mod", "enclave/attest/go.sum", "enclave/src/"],
        )

    def test_unparseable_instruction_raises(self):
        for text in ('COPY ["src/", /app/]', "COPY src/", 'COPY [1, 2]'):
            with self.subTest(text=text):
                with self.assertRaises(ValueError):
                    cd.dockerfile_copy_sources(text)

    def test_leading_dot_is_part_of_the_name(self):
        # `.src/` is a hidden directory, not `src/`; only a real `./` prefix
        # and leading slashes are context-root spellings.
        self.assertEqual(
            cd.dockerfile_copy_sources("COPY .src/ /app/\nCOPY ./src/ /app/\nCOPY /src/ /app/\nCOPY ././src/ /app/\n"),
            ["enclave/.src/", "enclave/src/", "enclave/src/", "enclave/src/"],
        )

    def test_real_dockerfile_sources_are_all_measured(self):
        with open(os.path.join(REPO, cd.DOCKERFILE)) as fh:
            sources = cd.dockerfile_copy_sources(fh.read())
        self.assertTrue(sources, "no COPY lines parsed from the real Dockerfile")
        for src in sources:
            with self.subTest(src=src):
                self.assertTrue(cd.is_measured(src), f"{src} is COPY'd but not in MEASURED")


class WorkflowFilters(unittest.TestCase):
    def test_parses_push_paths_block_only(self):
        text = """
on:
  push:
    branches: [main]
    paths:
      # a comment inside the list
      - 'enclave/src/**'
      - 'enclave/boot.sh'
      - "scripts/build-enclave.sh"
  workflow_dispatch:

jobs:
  build:
    steps:
      - name: not a path
"""
        self.assertEqual(
            cd.workflow_measured_filters(text),
            ["enclave/src/", "enclave/boot.sh", "scripts/build-enclave.sh"],
        )

    def test_real_workflow_filters_agree_with_measured(self):
        with open(os.path.join(REPO, cd.BUILD_WORKFLOW)) as fh:
            filters = cd.workflow_measured_filters(fh.read())
        self.assertTrue(filters)
        for entry in filters:
            with self.subTest(entry=entry):
                self.assertTrue(cd.is_measured(entry), f"{entry} triggers a build but is not in MEASURED")
        # And the other direction: everything MEASURED triggers a rebuild.
        for m in cd.MEASURED:
            with self.subTest(measured=m):
                self.assertIn(m, filters, f"{m} is MEASURED but would not trigger enclave-build.yml")


class SelfCheck(unittest.TestCase):
    def test_current_tree_has_no_gaps(self):
        os.chdir(REPO)
        self.assertEqual(cd.measured_paths_self_check(), [])

    def test_old_list_reports_the_reported_gaps(self):
        os.chdir(REPO)
        gaps = cd.measured_paths_self_check(measured=OLD_MEASURED)
        joined = "\n".join(gaps)
        for needle in ("enclave/attest/", "enclave/kmstool/", "scripts/build-enclave.sh"):
            with self.subTest(needle=needle):
                self.assertIn(needle, joined)

    def test_missing_dockerfile_is_a_gap_not_a_crash(self):
        gaps = cd.measured_paths_self_check(dockerfile="/nonexistent/Dockerfile")
        self.assertTrue(any("unreadable" in g for g in gaps))

    def test_unparseable_dockerfile_is_a_gap_not_a_crash(self):
        with tempfile.NamedTemporaryFile("w", suffix="Dockerfile", delete=False) as fh:
            fh.write('FROM scratch\nCOPY ["src/", /app/]\n')
            path = fh.name
        try:
            gaps = cd.measured_paths_self_check(dockerfile=path)
        finally:
            os.unlink(path)
        self.assertTrue(any("unparseable" in g for g in gaps), gaps)

    def test_measured_path_missing_from_build_trigger_is_a_gap(self):
        # The reverse direction: dropping a MEASURED path from the workflow's
        # push filter would let a change to it ship without a rebuild.
        with open(os.path.join(REPO, cd.BUILD_WORKFLOW)) as fh:
            text = fh.read()
        self.assertIn("      - 'enclave/boot.sh'\n", text)
        text = text.replace("      - 'enclave/boot.sh'\n", "")
        with tempfile.NamedTemporaryFile("w", suffix=".yml", delete=False) as fh:
            fh.write(text)
            path = fh.name
        try:
            os.chdir(REPO)
            gaps = cd.measured_paths_self_check(workflow=path)
        finally:
            os.unlink(path)
        self.assertEqual(
            [g for g in gaps if g.startswith("enclave/boot.sh ")],
            [f"enclave/boot.sh (MEASURED but not a build trigger in {path})"],
        )


# Short stand-ins for 96-hex measurements; the functions only compare them.
CUR, NEW, NEW2, OLD = "c" * 96, "a" * 96, "b" * 96, "d" * 96


class RecordRefusal(unittest.TestCase):
    """The record must be usable by deployed clients: `current` plus at most
    one other measurement, with `current` listed. The web client reads the
    first two accepted entries and refuses the whole record when `current` is
    not among them; stacked pre-accepts on 2026-11-23/24, 11-26 and 11-30 did
    exactly that."""

    def test_every_step_of_a_normal_rotation_passes(self):
        for name, current, accepted in (
            ("steady state", CUR, [CUR]),
            ("pre-accept", CUR, [NEW, CUR]),
            ("pre-accept, current listed first", CUR, [CUR, NEW]),
            ("publish, outgoing still listed", NEW, [NEW, CUR]),
            ("publish and prune", NEW, [NEW]),
            ("swap of the pending entry (#541)", CUR, [NEW2, CUR]),
            ("no accept-list at all (older shape)", CUR, []),
            ("duplicates and case", CUR, [NEW.upper(), NEW, CUR]),
            ("an invalid entry is skipped, as the client does", CUR, ["x", NEW, CUR]),
        ):
            with self.subTest(name):
                self.assertIsNone(cd.record_refusal(current, accepted))
                self.assertIsNotNone(cd.web_client_pins(current, accepted))

    def test_a_second_pre_accept_is_refused(self):
        # 3567e67 (2026-11-26) and 6e484d9 (2026-11-30) had this shape.
        kind, msg = cd.record_refusal(CUR, [NEW2, NEW, CUR])
        self.assertEqual(kind, "stacked")
        self.assertIn("lists 3 measurements", msg)
        self.assertIn("REFUSE THE WHOLE RECORD", msg)
        self.assertIn("inlined at its build", msg)
        self.assertIn("publish the pending measurement first", msg)
        self.assertIn("swap", msg)
        self.assertIn(cd.STACK_OVERRIDE_FLAG, msg)
        self.assertIn(cd.STACK_OVERRIDE_LABEL, msg)

    def test_five_wide_list_is_refused(self):
        # 74bf350 (2026-11-24): four pending entries ahead of current.
        kind, _ = cd.record_refusal(CUR, [NEW, NEW2, OLD, "e" * 96, CUR])
        self.assertEqual(kind, "stacked")

    def test_stacked_with_current_in_the_first_two_is_still_refused(self):
        # The web client would use this record (and ignore NEW2), but the
        # limit is current plus one; the message says what clients do with it.
        kind, msg = cd.record_refusal(CUR, [CUR, NEW, NEW2])
        self.assertEqual(kind, "stacked")
        self.assertNotIn("REFUSE THE WHOLE RECORD", msg)
        self.assertIn(f"ignore {NEW2[:8]}", msg)

    def test_two_wide_record_that_does_not_list_current_is_refused(self):
        # Within the width limit, yet the web client refuses it all the same.
        kind, msg = cd.record_refusal(CUR, [NEW])
        self.assertEqual(kind, "unlisted")
        self.assertIn("does not list `current`", msg)
        self.assertEqual(cd.record_refusal("not-a-pcr0", [CUR])[0], "unlisted")

    def test_web_client_pins_mirrors_pinsFrom(self):
        self.assertEqual(cd.web_client_pins(CUR, [CUR]), [CUR])
        self.assertEqual(cd.web_client_pins(CUR, []), [CUR])
        # Order does not matter for a two-entry list.
        self.assertEqual(cd.web_client_pins(CUR, [NEW, CUR]), [CUR, NEW])
        self.assertEqual(cd.web_client_pins(CUR, [CUR, NEW]), [CUR, NEW])
        # The outage: the list is cut to its first two entries, `current` is
        # not among them, and the whole record is refused.
        self.assertIsNone(cd.web_client_pins(CUR, [NEW2, NEW, CUR]))
        self.assertIsNone(cd.web_client_pins(CUR, [NEW]))
        # Current within the first two: used, and the third entry is ignored.
        self.assertEqual(cd.web_client_pins(CUR, [CUR, NEW, NEW2]), [CUR, NEW])
        self.assertEqual(cd.web_client_pins(CUR, [NEW, CUR, OLD]), [CUR, NEW])

    def _record(self, current, accepted):
        import json

        fh = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump({"current": {"pcr0": current}, "accepted_pcr0": accepted}, fh)
        fh.close()
        self.addCleanup(os.unlink, fh.name)
        return fh.name

    def _quiet(self, fn, *args, **kwargs):
        import contextlib
        import io

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            return fn(*args, **kwargs), buf.getvalue()

    def test_record_only_exit_status_and_override(self):
        fine = self._record(CUR, [NEW, CUR])
        stacked = self._record(CUR, [NEW2, NEW, CUR])
        self.assertEqual(self._quiet(cd.check_record, fine)[0], 0)
        status, out = self._quiet(cd.check_record, stacked)
        self.assertEqual(status, 1)
        self.assertIn("REFUSED", out)
        status, out = self._quiet(cd.check_record, stacked, allow_stacked=True)
        self.assertEqual(status, 0)
        self.assertIn("WARNING", out)
        # The override is for stacking only: a list that is wide AND never
        # names `current`, or a `current` that is not a measurement, is
        # refused with or without it (it used to be classed as stacked).
        for cur, acc in ((CUR, [NEW2, NEW]), (CUR, [NEW2, NEW, OLD]), ("not-a-pcr0", [NEW2, NEW, CUR])):
            self.assertEqual(cd.record_refusal(cur, acc)[0], "unlisted", (cur, acc))
            bad = self._record(cur, acc)
            self.assertEqual(self._quiet(cd.check_record, bad, allow_stacked=True)[0], 1)
            self.assertEqual(self._quiet(cd.check_record, bad)[0], 1)
        # Stacked with `current` listed last stays the overridable case.
        self.assertEqual(cd.record_refusal(CUR, [NEW2, NEW, CUR])[0], "stacked")
        unlisted = self._record(CUR, [NEW])
        self.assertEqual(
            self._quiet(cd.check_record, unlisted, allow_stacked=True)[0], 1
        )

    def test_the_committed_record_lists_current(self):
        # Only what no label can waive: the record parses and lists `current`.
        # Whether a stacked list is allowed is the workflow's own step, which
        # reads the pull request's label. Checked here without the override,
        # a deliberately stacked record would fail this test before that step
        # ran, and the label could never make the job pass.
        path = os.path.join(REPO, cd.PUBLISHED)
        self.assertEqual(
            self._quiet(cd.check_record, path, allow_stacked=True)[0], 0
        )


if __name__ == "__main__":
    sys.exit(unittest.main())
