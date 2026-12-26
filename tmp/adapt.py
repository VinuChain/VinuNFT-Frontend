def _rw(p,f):
    s=open(p,encoding='utf-8',newline='').read(); crlf='\r\n' in s; s=f(s.replace('\r\n','\n'))
    open(p,'w',encoding='utf-8',newline='').write(s.replace('\n','\r\n') if crlf else s)
def edit(p,pairs):
    def f(s):
        for a,b in pairs:
            assert s.count(a)==1,(p,s.count(a),a[:80]); s=s.replace(a,b)
        return s
    _rw(p,f)
def cut(p,start,end,new):
    def f(s):
        i=s.index(start); j=s.index(end,i); return s[:i]+new+s[j:]
    _rw(p,f)
import sys
# Names, signatures and the record format of the new code; none of its behaviour.
p=sys.argv[1]+'/src/common/indexCache.js'
edit(p,[
('const { scope: builtFrom, scannedAt, index, digest } = JSON.parse(text);','const { scope: builtFrom, id, scannedAt = 1, index, digest } = JSON.parse(text);'),
('digest !== digestOf(builtFrom, scannedAt, index)','digest !== digestOf(builtFrom, id, index)'),
('        scannedAt,\n        index,\n        digest: digestOf(builtFrom, scannedAt, index),','        id,\n        scannedAt,\n        index,\n        digest: digestOf(builtFrom, id, index),'),
('    const index = serialize(state);\n','    const index = serialize(state);\n    const id = ethers.utils.hexlify(ethers.utils.randomBytes(16));\n    lastId = id;\n'),
('function encode(','let lastId;\nfunction encode('),
('export async function storeIndex(copy) {','export async function storeIndex(copy, basedOn) {\n    if (!copy.state) {\n        await storeIndex({ state: copy, scannedAt: Date.now() });\n        return { storedId: lastId, overtaken: false };\n    }'),
])
