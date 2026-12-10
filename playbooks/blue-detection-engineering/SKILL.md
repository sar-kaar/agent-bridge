---
name: blue-detection-engineering
description: Write, test and tune detections — Sigma rules (convert to Splunk/Elastic/Sentinel/chainsaw), YARA rules, Suricata/Snort signatures — mapped to MITRE ATT&CK, validated against true-positive and benign data. Use when turning a finding, an attack technique or an incident into an alert.
---

# Detection engineering

Loop: pick a technique → know the telemetry → write the rule → test on attack data (must fire) → test on normal data (must stay quiet) → document → deploy → tune.

## 1. Scope the detection
- ATT&CK technique ID (e.g. T1059.001 PowerShell, T1110 brute force, T1053 scheduled task, T1505.003 web shell).
- Data source that actually records it (Sysmon EID 1 command line, 4688 with cmdline auditing, auditd execve, web access log, DNS log, NetFlow).
  No telemetry = no detection: note the logging gap as a finding instead.
- Prefer behaviour (parent→child, unusual path, encoded command) over brittle IOCs (one hash/IP).

## 2. Sigma (portable SIEM rule)
```yaml
title: Encoded PowerShell launched by an Office application
id: 4d9a0b6e-0000-4000-8000-000000000001
status: experimental
description: Office spawning PowerShell with an encoded command — common macro dropper behaviour.
references: [https://attack.mitre.org/techniques/T1059/001/]
tags: [attack.execution, attack.t1059.001]
logsource: { product: windows, category: process_creation }
detection:
  parent: { ParentImage|endswith: ['\winword.exe', '\excel.exe', '\powerpnt.exe', '\outlook.exe'] }
  child:  { Image|endswith: ['\powershell.exe', '\pwsh.exe'] }
  enc:    { CommandLine|contains: [' -enc', ' -EncodedCommand', ' -e '] }
  condition: parent and child and enc
falsepositives: [Rare admin automation launched from Office]
level: high
```
Convert / test: `sigma convert -t splunk -p sysmon rule.yml` (pySigma), `sigma convert -t lucene …` for Elastic, or run directly over EVTX with
`chainsaw hunt evtx/ -s rules/ --mapping mappings/sigma-event-logs-all.yml`.
Linux example logsource: `{ product: linux, service: auditd }` with `type: EXECVE` fields; web: `{ category: webserver }` with `cs-uri-query|contains`.

## 3. YARA (files / memory)
```yara
rule Webshell_PHP_Generic_Eval
{
  meta: author = "blue team" ; description = "PHP eval of request input" ; attack = "T1505.003"
  strings:
    $e1 = /eval\s*\(\s*(base64_decode|gzinflate|str_rot13)?\s*\(?\s*\$_(POST|GET|REQUEST|COOKIE)/ nocase
    $e2 = /(system|passthru|shell_exec|exec|popen)\s*\(\s*\$_(POST|GET|REQUEST)/ nocase
  condition: filesize < 500KB and any of them
}
```
Test: `yara -r -s rule.yar /var/www` (should hit planted sample, not clean code). Strings must be specific; always bound with filesize/magic (`uint16(0)==0x5A4D` for PE).

## 4. Suricata / Snort (network)
```
alert http any any -> $HOME_NET any (msg:"Possible Log4Shell JNDI lookup in HTTP"; flow:to_server,established;
  http.header; content:"${jndi:"; nocase; classtype:attempted-admin; reference:url,attack.mitre.org/techniques/T1190/; sid:9000001; rev:1;)
```
Test offline: `suricata -r attack.pcap -S local.rules -l out/ && cat out/fast.log`; replay a benign pcap to measure noise.

## 5. Validate and tune
- True positive: reproduce the technique in a lab (Atomic Red Team test for the technique ID) and confirm the rule fires.
- False positives: run over at least a week of normal data; add tight exclusions (exact parent path + signer), never broad ones.
- Record: technique, data source, rule file, test evidence, expected FP rate, response steps. Save with `finding_add severity=info` in a blueteam engagement
  or commit to the detection repo.
