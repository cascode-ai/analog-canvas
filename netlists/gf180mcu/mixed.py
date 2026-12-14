"""Run from WSL with the pinned models directory as argv[1]. Use a fresh temporary directory."""
from pathlib import Path
from tempfile import TemporaryDirectory
import json,hashlib,math,subprocess,sys
root=Path(__file__).resolve().parent
model=Path(sys.argv[1]).resolve()
template=(root/'mixed.sp').read_text()
families=['res','mimcap','moscap','bjt','diode']
corners=['typical','ff','ss','fs','sf']+[f+'_'+s for f in families for s in ['ff','ss']]
sha=lambda b: hashlib.sha256(b).hexdigest()
report={'pin':'84d7b62dc6fb5809ba8db99e76f70d49a7488981','engine':subprocess.check_output(['ngspice','-v'],text=True).splitlines()[1],'sha256':{},'temperature_C':27,'bias_V':{'g':1.05,'vdd':3.3,'b':0.64},'gate_ac_V':1,'tolerance':{'relative':1e-4,'absolute':{'voltage_V':1e-7,'current_A':1e-12,'transfer_V_per_V':1e-6}},'conditions':{}}
with TemporaryDirectory() as td:
 p=Path(td)
 for fn in ['sm141064.spice','sm141064_mim.spice','design.spice','smbb000149.spice']:
  b=(model/fn).read_bytes()
  (p/fn).write_bytes(b)
  report['sha256'][fn]=sha(b)
 for c in corners:
  if '_' in c: deck=template.replace(c.split('_')[0]+'_typical',c)
  else: deck=template.replace('.spice typical','.spice '+c)
  (p/'mixed.cir').write_text(deck)
  for f in p.glob('mixed3006.*'): f.unlink()
  r=subprocess.run(['ngspice','-n','-b','mixed.cir'],cwd=p,capture_output=True,text=True,check=True)
  log=(r.stdout+r.stderr).lower()
  assert not any(x in log for x in ['warning','error','failed','singular','ignored']), (c,log)
  def rows(ext):
   v=[[float(x) for x in l.split()] for l in (p/('mixed3006.'+ext)).read_text().splitlines()]
   assert all(math.isfinite(x) for a in v for x in a)
   return v
  (vdd,vout,idd,ib),=rows('op')
  ac=rows('ac')
  assert vdd==3.3 and 0<vout<3.3 and idd<0 and ib<0 and [f for f,re,im in ac]==[1e6,1e7,1e8]
  report['conditions'][c]=dict(deck_sha256=sha(deck.encode()),vout_V=vout,i_vdd_A=idd,i_vb_A=ib,ac_Hz_real_imag_V_per_V=ac)
  print(c,vout,idd,ac[-1])
(root/'mixed.json').write_text(json.dumps(report,indent=2)+'\n')
