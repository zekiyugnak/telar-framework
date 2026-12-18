# General Security Adversarial Rubric

## Purpose

Used by the Adversarial General Security Reviewer in `skills/orchestration/adversarial-code-review.md` when a sensitive path (auth, session, token, payment, crypto, migrations, access control) is in scope but no stack-specific security rubric could be resolved from the file paths and no default domain was given. It is the security floor's fallback: a sensitive path is never reviewed without a Security reviewer. When a domain is known, the domain rubric (mobile, web, backend-data, rust, desktop) is used instead.

## Reviewer mode

**Adversarial.** Same discipline as the generic rubric: fresh `Task()` instance, sees only WU spec + DoD + file scope + diff. Binary PASS/FAIL.

## Evaluation criteria

### GS. General security failures

A WU FAILS general security review if any of:

- GS1. Authorization is missing or enforced only on the caller side. Every read or write of protected data must check identity and ownership on the trusted side (IDOR, privilege escalation, missing role check → FAIL).
- GS2. Credentials, tokens, keys, or secrets are hard-coded, committed, logged, or returned in responses or error messages. Secrets must come from the environment or a secret store.
- GS3. Passwords or secrets are stored or compared unsafely: plaintext, fast unsalted hashes (MD5, SHA-1, bare SHA-256), non-constant-time comparison, or home-grown crypto instead of a vetted library.
- GS4. Sessions and tokens lack lifetime or revocation: no expiry (`exp`), no rotation of refresh tokens, no invalidation on logout or password change, or tokens accepted without signature and audience checks.
- GS5. External input (params, headers, body, files, URLs) reaches a query, command, path, template, or redirect without validation or parameterization: injection, path traversal, SSRF, open redirect.
- GS6. Payment, billing, or money-moving logic trusts client-supplied amounts, prices, or identifiers, or lacks idempotency and server-side verification.
- GS7. A schema or data migration weakens a security control: drops or loosens row-level security, access policies, constraints, or grants; or exposes a protected column or table.
- GS8. Logs, analytics, or error reports contain PII or credentials, or security-relevant failures (auth denied, token invalid) are swallowed silently.
- GS9. A new dependency or a security setting (TLS verification, CORS, cookie flags, CSRF protection) is introduced or relaxed without a stated justification.

## Verdict format

JSON per the schema. Use rule IDs GS1-GS9. The reviewer's `reviewer` field is `"general-security"`.
