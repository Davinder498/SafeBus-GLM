import json
import os
import pathlib
import secrets
import sys

# Called only with the new root-owned QA runtime directory.
root = pathlib.Path(sys.argv[1])
if not root.is_dir() or root.is_symlink() or any(root.iterdir()):
    raise SystemExit("QA requires an empty private directory")
if root.stat().st_mode & 0o077:
    raise SystemExit("QA directory not private")
password, api, signing = (secrets.token_hex(32) for _ in range(3))
valkey_address = "redis://:" + password + "@valkey:6379"
def write(name, data, mode=0o444, uid=None):
    p = root / name
    p.write_text(data)
    p.chmod(mode)
    if uid is not None:
        os.chown(p, uid, uid)
write("valkey.conf", "bind 0.0.0.0\nprotected-mode yes\nport 6379\n"
      "requirepass " + password + '\nsave ""\nappendonly no\nmaxmemory 128mb\nmaxmemory-policy noeviction\n')
write("pipeline.json", json.dumps({"valkey_address":valkey_address,"centrifugo_api_key":api}), 0o400, 10001)
write("signing-key", signing, 0o400)
write("centrifugo.json", json.dumps({
    "http_server":{"port":8000},
    "client":{"token":{"hmac_secret_key":signing,"issuer":"safebus-tracking-pilot",
                       "audience":"centrifugo-tracking-pilot"},"channel_limit":1},
    "websocket":{"disabled":True},
    "uni_http_stream":{"enabled":True},
    "health":{"enabled":True},
    "engine":{"type":"redis","redis":{"address":valkey_address}},
    "http_api":{"key":api},
    "channel":{"without_namespace":{"allow_subscribe_for_client":False,
        "allow_publish_for_client":False,"allow_publish_for_subscriber":False,
        "history_size":0,"history_ttl":"0s"}},
    "log":{"level":"warn"}
}))
