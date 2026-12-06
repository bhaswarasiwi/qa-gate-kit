# Python

- Use the active profile's lint/test commands (typically `ruff check .`, `pytest -q`).
- Dependencies: `pyproject.toml`, `requirements*.txt`, `poetry.lock`. A lockfile change needs a manifest change.
- Skip markers: `@pytest.mark.skip`, `@pytest.mark.xfail`, `pytest.skip(...)`, `@unittest.skip`, `self.skipTest(...)`.
- Do not lower coverage thresholds (`fail_under`) to get green.
