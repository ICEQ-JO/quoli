const SECRETS = [
  /qk_[0-9a-f]{48}|qp_[0-9a-f]{64}|qc_[0-9a-f]{48}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

/** Best-effort removal of common credential shapes before anything is stored. */
export function redact(text: string): string {
  return SECRETS.reduce((t, re) => t.replace(re, "[redacted]"), text);
}
