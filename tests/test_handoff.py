# A handoff must still reach the user when approvals are off ("Ask me before: nothing"); only autopilot refuses it.
# Also: an omitted tabId means the tab this agent used last, and busy pages do not turn network-idle waits into errors.
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
SW = "chrome.storage.local.set({approvalMode:%r,autopilot:%s})"
with harness.session("full.html") as (tool, T, page, J):
    sw = harness.CTX.service_workers[0]
    sw.evaluate(SW % ("off", "false"))
    tool("handoff", expect="user did not finish", expect_error=True, message="log in", timeoutMs=1500, **T)
    tool("ask_user", expect="yes", question="ok?")          # approvals off still auto-answers questions
    sw.evaluate(SW % ("off", "true"))
    tool("handoff", expect="autopilot is ON", expect_error=True, message="log in", timeoutMs=1500, **T)
    sw.evaluate(SW % ("risky", "false"))
    other = J(tool("tab_new", url="http://127.0.0.1:18999/index.html"))["tabId"]
    tool("page_info", expect="full.html", **T)              # this agent now uses the first tab again
    sw.evaluate("lastTabId = %d" % other)                   # another agent touches the other tab
    tool("page_info", expect="full.html")                   # omitted tabId: still our own tab
    tool("evaluate", expression="setInterval(()=>fetch('/api.json?'+Math.random()),100); 1", **T)
    tool("wait_for", expect="network still active", networkIdleMs=800, timeoutMs=2500, **T)
    tool("page_info", expect="Open agent tabs", expect_error=True, tabId=999999)
sys.exit(0)
