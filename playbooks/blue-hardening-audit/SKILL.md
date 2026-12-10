---
name: blue-hardening-audit
description: Defensive configuration audit of Linux servers, SSH, web servers/TLS/headers, Docker/Kubernetes and cloud accounts against CIS-style baselines — what to check, commands to check it, and how to report each gap with a fix. Use for VAPT "configuration review", pre-production hardening, or after an incident.
---

# Hardening audit

Run read-only checks; change nothing without the owner's approval. Record each gap with `finding_add` (severity by exploitability × impact) including the exact fix.

## Linux host
```bash
lynis audit system --quick --no-colour > lynis.txt; grep -E "Warning|Suggestion" lynis.txt     # broad baseline
uname -r; (apt list --upgradable 2>/dev/null || dnf check-update) | head -50                 # patch level
ss -tulpn                                                                                       # exposed services: is each needed? bound to 0.0.0.0?
awk -F: '($3==0){print}' /etc/passwd; awk -F: '($2==""){print $1}' /etc/shadow 2>/dev/null     # extra UID 0, empty passwords
grep -rE "NOPASSWD|ALL=\(ALL" /etc/sudoers /etc/sudoers.d/ 2>/dev/null
find / -xdev -perm -4000 -type f 2>/dev/null | xargs -r ls -l                                    # SUID (compare with GTFOBins)
find / -xdev -type f -perm -0002 ! -path '/proc/*' 2>/dev/null | head                           # world-writable files
systemctl is-enabled auditd 2>/dev/null; ufw status verbose 2>/dev/null || nft list ruleset | head -40
```
## SSH (`sshd -T` shows the effective config)
`permitrootlogin no` · `passwordauthentication no` (keys only) · `pubkeyauthentication yes` · `maxauthtries 3-4` · `x11forwarding no` ·
`allowusers/allowgroups` set · modern `kexalgorithms/ciphers/macs` (no cbc, no sha1) · fail2ban/sshguard active.

## Web server, TLS and headers
- `sec_scan recipe=sslscan` / `testssl.sh`: no SSLv3/TLS1.0/1.1, no RC4/3DES/CBC-SHA1, cert valid and complete chain, HSTS.
- Browser `security_headers` tool: CSP, X-Frame-Options/frame-ancestors, X-Content-Type-Options, Referrer-Policy, Permissions-Policy, cookie flags (Secure, HttpOnly, SameSite).
- Server banners/versions hidden (`server_tokens off`), directory listing off, default pages/admin panels removed, TRACE disabled, upload dirs non-executable.

## Containers
`docker ps --format '{{.Names}} {{.Image}}'`; per container `docker inspect` → not `Privileged`, no `/var/run/docker.sock` mount, non-root `User`,
`ReadonlyRootfs`, dropped capabilities, resource limits. Images: `trivy image <img>` for CVEs; `trivy config .` / `checkov -d .` for IaC/Dockerfiles.
Kubernetes: `kubectl auth can-i --list`, no cluster-admin for workloads, PodSecurity restricted, NetworkPolicies present, secrets not in env vars,
API server not public; `kube-bench` for CIS.

## Cloud (read-only credentials)
AWS: root MFA + no root keys, IAM users with old keys / no MFA, `*:*` policies, public S3 (`aws s3api get-bucket-policy-status`), security groups open to 0.0.0.0/0 on 22/3389/DBs,
CloudTrail on in all regions + log validation, GuardDuty on, IMDSv2 required. Tools: `prowler`, `scoutsuite`. Azure/GCP: equivalent CIS benchmarks.

## Report each gap as
Finding · evidence (command + output) · risk in this environment · exact remediation (config line / command) · priority. Group low-risk hygiene items into one finding.
