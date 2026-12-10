---
name: blue-log-triage
description: Blue team log triage for Linux auth/syslog/journald, web server access logs, Windows EVTX and cloud audit logs — find brute force, successful intrusions, web attacks, persistence and suspicious admin activity fast, with exact commands. Use when handed logs, an alert, or "was this box/site attacked?".
---

# Log triage

Goal: answer "what happened, when, from where, did it succeed, what did they touch" with evidence lines.
Work on COPIES of logs (`cp -a` into the engagement evidence folder, `sha256sum` them first). Never modify originals.

## 0. Orient (2 minutes)
- Time range and timezone of every source (`head -1`/`tail -1`, `journalctl --list-boots`). Normalize to UTC.
- Start an engagement: `engagement_start type=blueteam` → findings and timeline land in one folder.
- Pull indicators from the alert/ticket with `ioc_extract`, then grep for each across all logs.

## 1. Linux authentication
```bash
# failed vs accepted SSH, by source IP
grep -h "Failed password\|Invalid user" /var/log/auth.log* | grep -oE 'from [0-9.]+' | sort | uniq -c | sort -rn | head
grep -h "Accepted " /var/log/auth.log* | awk '{print $1,$2,$3,$9,$11}' | sort | uniq -c
journalctl -u ssh -u sshd --since "2 days ago" -o short-iso | grep -E "Accepted|Failed|Invalid"
# success AFTER many failures from the same IP = likely brute-force win → highest priority
last -Faiw | head -50 ; lastb -Fai | head -50          # wtmp / btmp
grep -h "sudo:" /var/log/auth.log* | grep -v "pam_unix" | tail -50   # privileged commands
grep -hE "useradd|usermod|groupadd|passwd\[|new user|new group" /var/log/auth.log*
```
Red flags: logins at odd hours, from new countries/ASNs, root logins, `sudo su`, new users or users added to sudo/wheel, SSH keys added.

## 2. Web access logs (nginx/apache, combined format)
```bash
L=/var/log/nginx/access.log*
zcat -f $L | awk '{print $1}' | sort | uniq -c | sort -rn | head -20              # top talkers
zcat -f $L | awk '$9>=500' | tail -50                                             # server errors (exploitation attempts)
zcat -f $L | grep -iE "union(\s|%20|\+)select|sleep\(|benchmark\(|information_schema|' or '1'='1" | head   # SQLi
zcat -f $L | grep -iE "\.\./|%2e%2e|/etc/passwd|win\.ini|php://|file://" | head  # traversal / LFI
zcat -f $L | grep -iE "<script|%3cscript|onerror=|javascript:" | head             # XSS probes
zcat -f $L | grep -iE "\\\$\{jndi:|\{\{.*\}\}|\$\{.*\}|;\s*(id|whoami|uname)|\|\s*(id|whoami)|cmd=|exec=" | head  # RCE/SSTI/log4shell
zcat -f $L | grep -iE "\.(php|jsp|aspx?)\?.*=(id|whoami|ls|cat)" | head            # webshell use
zcat -f $L | awk '{print $12,$13,$14}' | sort | uniq -c | sort -rn | head          # user agents (sqlmap, nuclei, curl, python)
```
Then: for every suspicious IP, list ALL its requests in order (`grep -F 'IP '`), check status codes (200 on an exploit path = likely success), and look for a new file being requested right after (uploaded webshell).

## 3. Windows EVTX (with chainsaw / hayabusa if installed, else python-evtx)
Key event IDs: 4624/4625 logon ok/fail (LogonType 3 network, 10 RDP), 4648 explicit creds, 4672 admin logon, 4720/4722/4728/4732 user created/enabled/added to group,
4688 process creation (+ command line), 4697/7045 service installed, 4698 scheduled task, 1102 log cleared, 4104 PowerShell script block, Sysmon 1/3/11/13.
```bash
chainsaw hunt ./evtx/ -s sigma/ --mapping mappings/sigma-event-logs-all.yml --json > chainsaw.json
hayabusa csv-timeline -d ./evtx/ -o timeline.csv && hayabusa logon-summary -d ./evtx/
```

## 4. Cloud audit (AWS CloudTrail / Azure / GCP)
Look for: ConsoleLogin without MFA, CreateAccessKey/CreateUser/AttachUserPolicy, AssumeRole from new principals, StopLogging/DeleteTrail,
PutBucketPolicy/PutBucketAcl making data public, GetSecretValue bursts, new regions in use.
```bash
jq -r '.Records[] | [.eventTime,.eventName,.userIdentity.arn,.sourceIPAddress,.errorCode] | @tsv' cloudtrail*.json | sort | less
```

## 5. Build the timeline and conclude
- One line per event: UTC time · source · host · actor · action · evidence file:line.
- State confidence per conclusion (confirmed / likely / possible) and what evidence would change it.
- Record each confirmed malicious activity with `finding_add` (severity by impact) and close with `engagement_report`.
- Hand off to blue-incident-response if anything succeeded (account login, code execution, data access).
