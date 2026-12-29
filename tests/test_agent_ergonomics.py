# Regression test for gaps seen in real agent sessions (Workday): run `agent-bridge unpacked` first.
import json, re, os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import session
with session("apply.html") as (tool, T, page, J):
    def ref(snap, pat):
        m = re.search(r"\[(\d+)\] " + pat, snap); assert m, f"no {pat} in snapshot"; return int(m.group(1))
    s = tool("snapshot", expect="options: Select one | Conversational | Fluent | Native", **T)
    tool("snapshot", expect="group=candidateIsPreviousWorker", **T)
    tool("snapshot", expect="[dropdown: use select_option]", **T)
    r = tool("select_option", expect="Fluent", ref=ref(s, 'combobox "Language'), value="fluent", **T)
    assert "--- page now" in r, "action did not return the page"
    tool("select_option", expect="Bachelor's Degree", ref=ref(s, 'combobox "Education'), value="Bachelors", **T)
    tool("select_option", expect="Indeed", ref=ref(s, 'button "How did you hear'), value="indeed", **T)
    tool("evaluate", expect="Indeed", expression="document.getElementById('src').textContent", **T)
    tool("fill_form", expect="Abhi", fields=[{"element": str(ref(s, 'textbox')), "value": "Abhi"}], **T)
    tool("click", expect="checked", element="No", **T)
    tool("click", ref=ref(s, 'button "Save and Continue'), **T)
    tool("click", expect="the page changed", expect_error=True, ref=ref(s, 'textbox'), **T)
    tool("wait_for", expect="condition met", text="application questions", timeout="20000", **T)
    tid2 = J(tool("tab_new", expect="--- page now", url="http://127.0.0.1:18999/apply.html", newTab=True))["tabId"]
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out", "dl-test/")
    tool("download", expect="savedTo", url="/apply.html", savePath=out, overwrite=True, **T)
    assert os.path.exists(out + "apply.html")
    tool("download", expect="refusing", expect_error=True, url="/apply.html", savePath="~/.ssh/x", **T)
    tool("file_dialog", expect="no native file dialog", action="list", title="AgentBridgeTestNoSuchDialog")
    tool("tabs_cleanup", expect="closed 2 tab")
