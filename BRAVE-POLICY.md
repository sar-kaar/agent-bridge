# Brave managed policy for Agent Bridge

This file controls how the Agent Bridge extension (ID `kihpppckcggnjpjolpengbckipmmacmp`) is installed into Brave. The managed policy lives at `/etc/brave/policies/managed/agent-bridge.json`.

After any change to this policy you must fully quit and reopen Brave for it to take effect.

## Modes

- **force_installed** — auto-install + auto-update, but toggle/Remove are LOCKED.
- **normal_installed** — auto-install + auto-update from the hub, togglable and removable, no Developer mode (RECOMMENDED).
- **unpacked (Load unpacked)** — manual, requires Developer mode ON at all times (turning Developer mode off disables it).

## Policy snippets

force_installed:

```json
{
  "ExtensionInstallForcelist": [
    "kihpppckcggnjpjolpengbckipmmacmp;http://127.0.0.1:18765/crx/updates.xml"
  ]
}
```

normal_installed:

```json
{
  "ExtensionSettings": {
    "kihpppckcggnjpjolpengbckipmmacmp": {
      "installation_mode": "normal_installed",
      "update_url": "http://127.0.0.1:18765/crx/updates.xml"
    }
  }
}
```

## Restore to locked force-install

The original locked policy is backed up at `policy-forcelist.backup.json` in this repo. To restore it:

```bash
sudo cp policy-forcelist.backup.json /etc/brave/policies/managed/agent-bridge.json
```

Then fully restart Brave.
