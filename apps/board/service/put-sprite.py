#!/usr/bin/python3 -I
"""Delivery adapter for stock fleet. The response travels over stdin, never in argv."""
import base64
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

name, destination, source = sys.argv[1:]
leaf = Path(destination).name
if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}",name) or not re.fullmatch(r"[a-f0-9-]{36}\.json",leaf):
    raise SystemExit("Invalid Board destination")
home = Path.home()
api = home/"ops/sprites/sprite-api.mjs"
cfg = (home/".config/sprites"/(name+".api")).read_text().strip()
data = base64.b64encode(Path(source).read_bytes()).decode("ascii")
with tempfile.NamedTemporaryFile(dir=Path(source).parent,mode="w") as script:
    # Keep directory handles open through the rename, including if a client exits.
    script.write(f"""exec python3 -I - <<'PY'
import os,base64,uuid
os.umask(0o077)
flags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
fd=os.open(os.path.expanduser('~'),flags)
for part in ('work','.thread-board','inbox'):
    fd=os.open(part,flags,dir_fd=fd)
    st=os.fstat(fd)
    if st.st_uid!=os.getuid() or st.st_mode&0o022: raise SystemExit(1)
tmp=uuid.uuid4().hex+'.part'
with os.fdopen(os.open(tmp,os.O_CREAT|os.O_WRONLY|os.O_EXCL,0o600,dir_fd=fd),'wb') as out:
    out.write(base64.b64decode('{data}'))
os.replace(tmp,'{leaf}',src_dir_fd=fd,dst_dir_fd=fd)
PY
""")
    script.flush()
    subprocess.run(["node",str(api),"script",name,script.name],check=True,timeout=25,
        env={**os.environ,"SPRITES_API_CONFIG":cfg,"SPRITE_AUTO_APPROVE":"!none","SPRITE_RUN_SECONDS":"20"},
        stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
