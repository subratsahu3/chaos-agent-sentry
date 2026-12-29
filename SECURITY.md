# Security Policy

Thank you for helping keep **chaos-agent-sentry** secure.

## Security & Integrity Controls

- **Least-privilege CI/CD**: All GitHub Actions workflows declare explicit `permissions:` and `timeout-minutes:`.
- **Automated Security Gates**: `.github/workflows/security.yml` runs Python AST risk checks, high-confidence secret scanning, workflow policy checks, and CycloneDX 1.5 SBOM generation on every push, pull request, and weekly schedule.
- **Cryptographic Integrity Fingerprinting**: Source files are fingerprinted in `SHA256SUMS.txt` with a deterministic binary SHA-256 Merkle root (`MERKLE_ROOT_SHA256`).
- **Dependency Hygiene**: `.github/dependabot.yml` keeps ecosystems and GitHub Actions updated weekly.
- **No Committed Secrets**: `.gitignore` blocks `.env` and local credential files.

## Verify Repository Fingerprint

```bash
python scripts/verify_fingerprint.py --verify
```

After making intentional edits, regenerate the manifest:

```bash
python scripts/verify_fingerprint.py --update
```

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Use one of these private reporting channels:

1. **GitHub Private Vulnerability Reporting (preferred):** Open the repository **Security** tab and select **Report a vulnerability**.
2. **Email:** **subratsahu195@gmail.com**

Include the affected commit/version, impact summary, and minimal reproduction steps. You will receive an initial acknowledgment within **72 hours**.
