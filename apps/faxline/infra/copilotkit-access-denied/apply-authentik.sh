#!/usr/bin/env bash
# CopilotKit "no access" experience.
#
# Enforcement lives in the OAuth2 authorization flow: a redirect stage sends
# users who are NOT in copilotkit-local-evaluators to https://access.lab.innotel.us/
# Members skip the stage and the flow completes normally.
#
# The application-level policy binding is intentionally DISABLED: its denial page
# cannot be customised, so instead the app tile stays launchable and non-members
# land on the friendly page via the authorization flow (no tokens are issued).
set -euo pipefail
T=$(docker inspect cerulean-authentik --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n 's/^AUTHENTIK_BOOTSTRAP_TOKEN=//p')
export AT="$T"
python3 - <<'PY'
import json, os, urllib.request, urllib.error
T=os.environ["AT"]; B="http://127.0.0.1:9000/api/v3"
FLOW_SLUG="default-provider-authorization-implicit-consent"
APP_SLUG="copilotkit"
TARGET="https://access.lab.innotel.us/"
NAME="copilotkit-denied-redirect"
POLICY="copilotkit-group-access"
def call(m,p,b=None):
    r=urllib.request.Request(B+p,method=m,data=json.dumps(b).encode() if b is not None else None,
      headers={"Authorization":"Bearer "+T,"Content-Type":"application/json"})
    try:
        with urllib.request.urlopen(r,timeout=25) as x:
            raw=x.read(); return x.status,(json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e: return e.code, e.read().decode()[:200]
def res(p):
    s,d=call("GET",p); return d.get("results",[]) if isinstance(d,dict) else []

flow=[f for f in res("/flows/instances/?page_size=200") if f["slug"]==FLOW_SLUG][0]
app=[a for a in res("/core/applications/?page_size=200") if a["slug"]==APP_SLUG][0]
pol=[p for p in res("/policies/all/?page_size=200") if p["name"]==POLICY][0]["pk"]

# 1. redirect stage (non-members only)
st=[s for s in res("/stages/redirect/?page_size=100") if s["name"]==NAME]
if st:
    stage=st[0]["pk"]
    if st[0].get("target_static")!=TARGET:
        call("PATCH",f"/stages/redirect/{stage}/",{"name":NAME,"mode":"static","target_static":TARGET,"keep_context":False})
else:
    s,d=call("POST","/stages/redirect/",{"name":NAME,"mode":"static","target_static":TARGET,"keep_context":False})
    stage=d["pk"]; print("created redirect stage", stage)

# 2. attach it to the authorization flow
fsb=[b for b in res("/flows/bindings/?page_size=200") if b.get("stage")==stage and b.get("target")==flow["pk"]]
if fsb: fsb_pk=fsb[0]["pk"]
else:
    s,d=call("POST","/flows/bindings/",{"target":flow["pk"],"stage":stage,"order":0,
        "evaluate_on_plan":True,"re_evaluate_policies":True})
    fsb_pk=d["pk"]; print("created flow stage binding", fsb_pk)

# 3. gate it: negate => stage runs only for non-members
pb=[b for b in res("/policies/bindings/?page_size=200") if b.get("target")==fsb_pk]
if pb:
    call("PATCH",f"/policies/bindings/{pb[0]['pk']}/",{"policy":pol,"target":fsb_pk,"order":0,
        "enabled":True,"negate":True,"timeout":30,"failure_result":False})
else:
    call("POST","/policies/bindings/",{"policy":pol,"target":fsb_pk,"order":0,"enabled":True,
        "negate":True,"timeout":30,"failure_result":False})
    print("bound policy (negate) to stage binding")

# 4. stray flow-level binding would deny members outright - remove it
for b in res("/policies/bindings/?page_size=200"):
    if b.get("target")==flow["pk"] and b.get("policy")==pol:
        call("DELETE",f"/policies/bindings/{b['pk']}/"); print("removed stray flow binding", b["pk"])

# 5. app-level gate stays disabled so the tile launches into the friendly flow
for b in res(f"/policies/bindings/?target={app['pk']}&page_size=50"):
    if b.get("enabled"):
        s,_=call("PUT",f"/policies/bindings/{b['pk']}/",{"policy":b["policy"],"target":app["pk"],
            "order":b.get("order",0),"negate":b.get("negate",False),"enabled":False,
            "timeout":b.get("timeout",30),"failure_result":b.get("failure_result",False)})
        print("disabled app-level binding", b["pk"], "->", s)
print("ok: non-members ->", TARGET, "| members -> app")
PY
