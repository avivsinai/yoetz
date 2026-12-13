"""Run both workflow publish steps with a fake, network-free Skild."""

from pathlib import Path
from shlex import quote
from shutil import which
from subprocess import run
from tempfile import TemporaryDirectory
from textwrap import dedent


ROOT = Path(__file__).resolve().parents[1]
VERSION = "1.2.3"
FAKE_SKILD = r"""
npx() {
  printf 'fake skild:'
  printf ' %s' "$@"
  printf '\n'
  [[ "$1" == --no-install ]] || return 1
  shift
  [[ "$1" == skild && "$2" == publish ]] || return 1
  if [[ "$SKILD_MOCK_MODE" == denied ]]; then
    echo "Publisher access denied"
    return 1
  fi
  if [[ "$SKILD_MOCK_MODE" == alias-busy && " $* " == *" --alias "* ]]; then
    echo "Alias already in use"
    return 1
  fi
  return 0
}
"""


def publish_block(workflow):
    lines = iter(workflow.splitlines())
    if "      - name: Publish skills" not in lines:
        raise AssertionError("missing Publish skills step")
    for line in lines:
        if line == "        run: |":
            break
        if not line.startswith("        "):
            raise AssertionError("missing Publish skills run block")
    else:
        raise AssertionError("missing Publish skills run block")
    body = []
    for line in lines:
        if line and not line.startswith("          "):
            break
        body.append(line)
    return dedent("\n".join(body))


def check_publish(workflow, cwd, skill_names, mode):
    # Empty inherited environment; only these two real commands and the fake
    # npx are available to the publish step. No npm fetch or credentials.
    utilities = ""
    for command in ("basename", "grep"):
        utilities += f"{command}() {{ {quote(which(command))} \"$@\"; }}\n"
    result = run(
        [which("bash"), "--noprofile", "--norc", "-e", "-o", "pipefail"],
        input=utilities + FAKE_SKILD + publish_block(workflow),
        cwd=cwd,
        env={"PATH": "/nonexistent", "TAG_VERSION": VERSION, "SKILD_MOCK_MODE": mode},
        text=True,
        capture_output=True,
    )
    expected = []
    for skill in sorted(skill_names):
        cmd = f"fake skild: --no-install skild publish --dir skills/{skill}/ --name @avivsinai/{skill}"
        expected.append(f"{cmd} --alias {skill} --skill-version {VERSION}")
        if mode == "alias-busy":
            expected.append(f"{cmd} --skill-version {VERSION}")
    calls = [line for line in result.stdout.splitlines() if line.startswith("fake skild:")]
    if calls != expected or result.returncode != (1 if mode == "denied" else 0):
        raise AssertionError(
            f"{mode}: expected {expected}, got {calls}, exit {result.returncode}\n"
            f"{result.stdout}{result.stderr}"
        )


def main():
    with TemporaryDirectory() as tmp:
        skill = Path(tmp, "skills", "yoetz", "SKILL.md")
        skill.parent.mkdir(parents=True)
        skill.write_text("# test skill\n", encoding="utf-8")
        for name in ("release.yml", "publish-skill.yml"):
            workflow = (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8")
            for mode in ("ok", "alias-busy", "denied"):
                check_publish(workflow, tmp, ["yoetz"], mode)
            print(f"{name}: scoped publish, scoped alias retry, and denial verified")


if __name__ == "__main__":
    main()
