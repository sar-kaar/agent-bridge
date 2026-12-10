---
name: blue-threat-hunting
description: Hypothesis-driven threat hunting across endpoints, network and cloud — form a hypothesis from ATT&CK/threat intel, hunt with stacking/long-tail analysis, pcap and log queries, then turn every hit into a finding or a detection. Use for proactive hunts or after new threat intel.
---

# Threat hunting

## 1. Hypothesis
"If an attacker did <technique> here, we would see <artifact> in <data source>." Example: *Attackers persist via systemd services; we would see
service units created outside package management in the last 30 days.* Pick from ATT&CK, recent incidents, or intel (`ioc_extract` the report).

## 2. Techniques
- **Stacking / long tail**: count occurrences across the fleet; the rare ones are interesting.
  `cat */services.txt | awk '{print $1}' | sort | uniq -c | sort -n | head` · parent→child pairs · user-agents · listening ports · autoruns.
- **Baselines**: compare against a known-good host or last month (new admin users, new outbound destinations, new cron entries).
- **Frequency / beaconing**: regular intervals to one destination (C2). From Zeek conn.log:
  `zeek-cut ts id.orig_h id.resp_h id.resp_p < conn.log | awk '{print $2,$3,$4}' | sort | uniq -c | sort -rn | head`
- **Rare DNS**: long/random-looking subdomains (DGA, DNS tunnelling): `tshark -r cap.pcap -Y dns.flags.response==0 -T fields -e dns.qry.name | awk '{print length, $0}' | sort -rn | head`
  or `sec_scan recipe=tshark_summary params={"file":"cap.pcap"}`.

## 3. Hunt queries to start with
| Hypothesis | Where | Look for |
|---|---|---|
| Web shell | web roots, access logs | new .php/.jsp/.aspx in upload dirs; POSTs to static-looking files; `cmd=`/`exec=` params |
| SSH key persistence | authorized_keys on all hosts | keys not in your inventory, recently modified files |
| Credential dumping | Sysmon 10 / 4688 | access to lsass, `procdump -ma lsass`, `comsvcs.dll MiniDump`, `sekurlsa` |
| Lateral movement | 4624 type 3/10, 7045 | new service installs, PsExec-style names, admin shares from workstations |
| Exfiltration | proxy / NetFlow / CloudTrail | large outbound to new destinations, rclone/mega/transfer.sh, S3 GetObject bursts |
| Cloud key abuse | CloudTrail | access keys used from new IP/ASN, new regions, ListBuckets → GetObject sequences |

## 4. Close the loop
- Hit → treat as incident (blue-incident-response), `finding_add` with evidence.
- No hit → document the hunt (hypothesis, data, queries, result) — it is evidence of coverage — and write a detection (blue-detection-engineering) so the next one is automatic.
- Gaps (logs you needed but didn't have) are findings too.
