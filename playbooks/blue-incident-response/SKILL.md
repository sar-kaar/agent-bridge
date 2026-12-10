---
name: blue-incident-response
description: Incident response runbook (NIST 800-61 / PICERL) for a suspected compromise of a Linux or Windows host, web app or cloud account — triage, volatile evidence capture, scoping, containment, eradication, recovery and the report, with commands. Use when a host or account may be compromised.
---

# Incident response

Rules: get the owner's go-ahead for every containment step (isolating a server is an outage). Preserve evidence BEFORE changing anything.
Hash every artifact you collect (`sha256sum`), note who/when/where (chain of custody) in `notes.md` of the engagement.

## 1. Triage (first 15 minutes)
- What triggered it? Get the alert, the time, the asset, the owner. `engagement_start type=blueteam name=ir-<asset>-<date>`.
- Severity: is it ongoing (active C2, data leaving, ransomware encrypting)? → contain immediately after a minimal volatile capture.

## 2. Volatile evidence (Linux, run as root, write to an external/other disk)
```bash
OUT=/mnt/ir/$(hostname)-$(date -u +%Y%m%dT%H%MZ); mkdir -p $OUT
date -u > $OUT/time.txt; uptime >> $OUT/time.txt
ps auxwwf > $OUT/ps.txt; ls -l /proc/*/exe 2>/dev/null > $OUT/proc-exe.txt   # "(deleted)" binaries are a red flag
ss -tupanw > $OUT/sockets.txt; ip a > $OUT/ip.txt; ip r > $OUT/route.txt; arp -an > $OUT/arp.txt
who -a > $OUT/who.txt; last -Faiw > $OUT/last.txt
lsof -nP > $OUT/lsof.txt 2>/dev/null
cat /etc/passwd /etc/shadow /etc/group > $OUT/accounts.txt 2>/dev/null
for u in /root /home/*; do cat $u/.ssh/authorized_keys 2>/dev/null | sed "s|^|$u: |"; done > $OUT/authorized_keys.txt
crontab -l > $OUT/cron-root.txt 2>&1; ls -la /etc/cron* /var/spool/cron* > $OUT/cron-ls.txt 2>&1
systemctl list-units --type=service --all > $OUT/services.txt; systemctl list-timers --all > $OUT/timers.txt
find / -xdev -newermt "$(date -d '-3 days' +%F)" -type f ! -path '/proc/*' ! -path '/sys/*' 2>/dev/null > $OUT/recent-files.txt
sha256sum $OUT/* > $OUT/SHA256SUMS
# memory (if allowed and tooling present): avml $OUT/mem.lime   → analyze with volatility3
```
Windows equivalents: `tasklist /v`, `netstat -abno`, `wmic process get processid,parentprocessid,commandline`, `schtasks /query /fo LIST /v`,
`reg query HKLM\Software\Microsoft\Windows\CurrentVersion\Run`, `Get-WinEvent`, KAPE/Velociraptor collection, memory with winpmem.

## 3. Persistence checklist (Linux)
authorized_keys · new/UID-0 users · sudoers.d · cron/at/systemd timers · systemd services/unit drop-ins · /etc/rc.local · ~/.bashrc/.profile/.zshrc ·
/etc/ld.so.preload · PAM modules (/etc/pam.d, /lib/security) · web shells in web roots (`find /var/www -newer /etc/hostname -name '*.php'`) ·
kernel modules (`lsmod`) · setuid binaries (`find / -perm -4000 -xdev`) · docker containers/images you don't recognize.

## 4. Scope
- Pivot on every indicator (IP, domain, hash, user, file name) across all hosts and logs: `ioc_extract` on findings → grep everywhere.
- Identify patient zero, initial access vector, lateral movement, data accessed/exfiltrated, and the full set of affected accounts/hosts.
- Use blue-log-triage for logs and blue-malware-triage for any binary/script found.

## 5. Contain (with owner approval)
Network-isolate the host (security group / VLAN / EDR isolate), disable/rotate compromised accounts and keys, revoke sessions/tokens,
block IOCs at firewall/DNS/proxy, snapshot cloud disks before changes. Do not power off before memory capture unless damage is ongoing.

## 6. Eradicate & recover
Remove persistence found in step 3, patch the initial-access vulnerability, rebuild from known-good images when root was obtained,
rotate ALL credentials the attacker could have seen, restore data from backups taken before the intrusion, monitor closely for re-entry.

## 7. Report
Timeline (UTC), root cause, impact (data, systems, users), actions taken, IOCs (`ioc_extract`), and lessons learned with owners and dates.
Record findings with `finding_add`, generate with `engagement_report`. Separate facts from assumptions.
