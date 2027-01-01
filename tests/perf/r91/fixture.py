import sys,hashlib,json,shutil,zipfile
from pathlib import Path
dst=Path('lib3/vault')
shutil.copytree(Path(sys.argv[1])/'vault',dst)
book=next((dst/'GlossTrail/workspace/books').glob('*.json'))
b=json.loads(book.read_bytes())
file=dst/'GlossTrail'/b['source']['path']
with zipfile.ZipFile(file) as z:
 base={f:z.read(f) for f in z.namelist()}
names=['z','a','k']
opf=base['content.opf'].decode().split('<manifest>')[0]+'<manifest>'+''.join('<item id="'+i+'" href="'+i+'.xhtml" media-type="application/xhtml+xml"/>' for i in names)+'</manifest><spine>'+''.join('<itemref idref="'+i+'"/>' for i in names)+'</spine></package>'
with zipfile.ZipFile(file,'w') as z:
 for k in ('mimetype','META-INF/container.xml'):z.writestr(k,base[k])
 z.writestr('content.opf',opf)
 for i in names:z.writestr(i+'.xhtml','<html xmlns="http://www.w3.org/1999/xhtml"><head><title>'+i+'</title></head><body><p>正文 '+i+'First 前段 🍀 中间 '+i+'Middle 段后 '+i+'Last 末尾。</p></body></html>')
b['source'].update(sha256=hashlib.sha256(file.read_bytes()).hexdigest(),byteSize=file.stat().st_size)
book.write_text(json.dumps(b,ensure_ascii=False,separators=(',',':')))
