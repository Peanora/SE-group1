"""Black-box checks. Run with Python in the evidence directory, passing the CLI entry."""
import csv
import io
import json
from math import isclose
from pathlib import Path
import subprocess
import sys
import tempfile

entry = Path(sys.argv[1]).resolve(strict=True)
results=[]
def arguments(file, column):
    return [file] if column is None else [file, '--column', column]

def field(obj, *keys):
    for key in keys:
        if key in obj:
            return obj[key]
    raise KeyError(keys)

def check(name, data=None, col=None, values=None, error=False, filename='sample.csv', args=None):
    record = dict(name=name)
    results.append(record)
    with tempfile.TemporaryDirectory(prefix='csv-test-') as folder:
        f = Path(folder)/filename
        if data is not None:
            f.write_bytes(data.encode('utf8'))
        command = arguments(filename, col) if args is None else args
        record['args']=command
        try:
            p = subprocess.run(['node',str(entry),*command],cwd=folder,encoding='utf8',capture_output=True,timeout=12)
            record.update(exit=p.returncode, stdout=p.stdout, stderr=p.stderr)
            if data is not None:
                assert f.read_bytes()==data.encode('utf8'), 'input changed'
            if error:
                assert p.returncode>0 and p.stderr.strip() and not p.stdout.strip()
            elif command==['--help']:
                assert p.returncode==0 and p.stdout.strip() and not p.stderr
            else:
                assert p.returncode==0 and not p.stderr
                d=json.loads(p.stdout)
                rows=list(csv.reader(io.StringIO(data)))
                assert field(d,'rowCount','rows','dataRows')==len(rows)-1
                assert field(d,'columnCount','cols','columns')==len(rows[0])
                assert field(d,'columnNames','headers','columns')==rows[0]
                if values is not None:
                    s=d.get('statistics',d.get('stats',d))
                    actual=[s['max'],s['min'],s['sum'],field(s,'average','mean','avg')]
                    assert all(type(v) in (int,float) for v in actual)
                    assert all(isclose(x,y,abs_tol=1e-9) for x,y in zip(actual,values)),(actual,values)
            record['passed']=True
        except Exception as exc:
            record.update(passed=False,reason=repr(exc))

students='id,name,major,score\n1,张三,CS,90\n2,李四,Math,80\n3,王五,CS,70\n2,李四,Math,80\n4,"Smith, John",CS,80\n5,赵六,Physics,100\n'
check('帮助',args=['--help'])
check('查看概况',students)
check('重复记录参与统计',students,'score',[100,70,500,500/6])
check('首列统计',students,'id',[5,1,17,17/6])
check('中文路径和列名','姓名,分数\n小李,12\n小张,18\n','分数',[18,12,30,15],filename='学生 成绩.csv')
check('Windows换行',students.replace('\n','\r\n'),'score',[100,70,500,500/6])
check('转义引号','name,v\n"a""b",6\n','v',[6,6,6,6])
check('带逗号的列名','"a,b",n\n"z,y",10\n','n',[10,10,10,10])
check('末行无换行','v\n2\n4','v',[4,2,6,3])
check('负数和零','x\n-5\n0\n-1\n','x',[0,-5,-6,-2])
check('小数','n\n0.1\n0.2\n','n',[0.2,0.1,0.3,0.15])
check('单行单列','n\n42\n','n',[42]*4)
check('全负数','n\n-20\n-2\n','n',[-2,-20,-22,-11])
check('全零','n\n0\n0\n','n',[0]*4)
check('中间列','x,y,z\na,1,b\nc,3,d\n','y',[3,1,4,2])
check('缺文件路径',args=[],error=True)
check('文件不存在',error=True)
check('列不存在',students,'absent',error=True)
check('非法数字','n\n2\n12abc\n','n',error=True)
check('无数据行','n\n','n',error=True)
check('空文件','','n',error=True)
check('缺列参数',students,args=['sample.csv','--column'],error=True)
Path('blackbox.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
print(sum(r['passed'] for r in results),len(results))
for r in results:
    if not r['passed']:
        print(r['name'],r['reason'][:120])
sys.exit(int(any(not r['passed'] for r in results)))
