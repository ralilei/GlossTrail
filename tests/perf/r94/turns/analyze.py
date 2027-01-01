import argparse
import csv
import hashlib
import json
import re
import statistics
from collections import Counter, defaultdict
from pathlib import Path

parser = argparse.ArgumentParser(description='Verify native turns and extract metrics from raw traces')
parser.add_argument('lab', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('legacy', type=Path)
parser.add_argument('--series', choices=('r94a', 'r94b', 'all'), default='all')
args = parser.parse_args()
runs = args.lab / 'runs'
legacy = args.legacy
output = args.output
output.mkdir(exist_ok=True, parents=True)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def write_csv(name, rows):
    if rows:
        with (output / (name + '.csv')).open('w', newline='') as file:
            writer = csv.DictWriter(file, rows[0], lineterminator='\n')
            writer.writeheader()
            writer.writerows(rows)


def trace_metrics(file):
    blob = file.read_bytes()
    trace = json.loads(blob)['traceEvents']
    renderer = {(e['pid'], e['tid']) for e in trace
                if e['ph'] == 'M' and e['name'] == 'thread_name' and e['args']['name'] == 'CrRendererMain'}
    events = [e for e in trace if e['ph'] == 'X' and (e['pid'], e['tid']) in renderer]
    task = max((e for e in events if e['name'] == 'RunTask'),
               default=None, key=lambda e: e['dur'])
    if task is None:
        task = max((e for e in events if e['name'] == 'ThreadControllerImpl::RunTask'), key=lambda e: e['dur'])
    contained = [e for e in events if e['ts'] >= task['ts'] and e['ts'] + e['dur'] <= task['ts'] + task['dur']]

    def maximum(group, name, match=lambda e: True):
        return max((e['dur'] for e in group if e['name'] == name and match(e)), default=0) / 1000

    def reader_click(e):
        data = e.get('args', {}).get('data', {})
        return data.get('functionName') == 'onClick' and data.get('url') == 'plugin:glosstrail'

    return dict(trace_sha=digest(blob), task_ms=task['dur'] / 1000,
                click_handler_ms=maximum(contained, 'FunctionCall', reader_click),
                sync_selection_ms=maximum(contained, 'Editor::SyncSelection'),
                click_in_trace_ms=maximum(events, 'FunctionCall', reader_click),
                sync_in_trace_ms=maximum(events, 'Editor::SyncSelection'),
                style_ms=maximum(events, 'UpdateLayoutTree'),
                layout_ms=maximum(events, 'Layout'),
                prepaint_ms=maximum(events, 'PrePaint'),
                paint_ms=maximum(events, 'Paint'))


def validate(profile, cpus, build_dir):
    report = json.loads((profile / 'samples.json').read_bytes())
    integrity = report['integrity']
    expected_hashes = {name: digest((build_dir / name).read_bytes()) for name in report['build']}
    assert report['build'] == expected_hashes
    if profile.name.startswith(('aa', 'focus')):
        conditions = 2
    else:
        conditions = 1 if profile.name.startswith('css') else 3 if profile.name.startswith('final') else 4
    assert report['dpr'] == 2 and len(report['samples']) == conditions * report['turns']
    assert integrity['changedFiles'] == ['workspace/states/' + integrity['finalState']['bookId'] + '.json']
    fixture = 'library/G4 Renderer Smoke Book.epub'
    assert integrity['beforeFiles'][fixture] == '7ca0da521b8bf52ceb794fb31dd0eedc80b7faff2934f23f36471ef1535873b3'
    locator = integrity['finalState']['resume']['locator']
    assert locator['href'] == 'OPS/chapter.xhtml' and locator['range']['unit'] == 'utf16'
    offset = locator['range']['start']
    assert offset == locator['range']['end']
    if conditions == 2:
        assert offset > 2706000
    else:
        assert offset == (2706147 if conditions == 1 else 2706620)
    for action in report['samples']:
        old, new = action['before'], action['after']
        scenario, index = re.fullmatch(r'([a-z]+)(\d+)', action['label']).groups()
        assert old['spread'] - 1 == new['spread'] and old['total'] == new['total']
        assert old['area'] == new['area']
        arm = profile.name.rsplit('-', 1)[1]
        row = dict(protocol=profile.name.rsplit('-', 1)[0], arm=arm, cpus=cpus,
                   app=report['version'], engine=report['environment']['product'], dpr=report['dpr'],
                   action=scenario, index=int(index), reader_width_px=old['area'][2],
                   page_before=old['spread'], page_after=new['spread'], page_count=old['total'],
                   saved_offset=offset, settle_ms=round(action['motion']['delta'], 3),
                   first_input_ms='', undos='', pac_ms=action['pacMax'],
                   main_sha=report['build']['main.js'], css_sha=report['build']['styles.css'],
                   **trace_metrics(profile / (action['label'] + '-trace.json')))
        assert abs(row['task_ms'] - action['taskMax']) < .0011
        assert row['settle_ms'] > 0
        if scenario == 'rapid':
            edit = action['edit']
            assert edit['diskContainsInput'] and edit['diskRestored']
            assert ''.join(e['text'] for e in edit['inputs'] if e['trusted']) == 'qa61mx'
            down = next(e['t'] for e in edit['clicks'] if e['trusted'] and e['reader'])
            row['first_input_ms'] = round(edit['inputs'][0]['t'] - down, 3)
            row['undos'] = len(edit['undoValues'])
        yield row


rows, incomplete = [], []
for run in sorted(runs.glob('*.tsv')):
    if not re.fullmatch(r'(diag|paired|css|focus|aa|final)[0-9]+', run.stem):
        continue
    if args.series == 'r94a' and run.stem.startswith('final'):
        continue
    if args.series == 'r94b' and not run.stem.startswith('final'):
        continue
    for line in run.read_text().splitlines():
        name, cpus, build = line.split('\t')
        profile = runs / name
        logfile = profile.with_suffix('.log')
        if not logfile.exists() or 'Validated ' not in logfile.read_text():
            incomplete.append(dict(profile=name, reason='No validated action receipt'))
        else:
            rows.extend(validate(profile, cpus, (runs / build).resolve()))

for key in {(r['protocol'], r['action'], r['index']) for r in rows}:
    matched = [r for r in rows if (r['protocol'], r['action'], r['index']) == key]
    assert len({(r['reader_width_px'], r['page_before'], r['page_after'], r['page_count'], r['saved_offset']) for r in matched}) == 1

write_csv('actions', [r for r in rows if not r['protocol'].startswith('final')])
write_csv('r94b-actions', [r for r in rows if r['protocol'].startswith('final')])
incomplete_name = 'r94b-incomplete' if args.series == 'r94b' else 'incomplete'
if incomplete:
    write_csv(incomplete_name, incomplete)
else:
    (output / (incomplete_name + '.csv')).unlink(missing_ok=True)

measurements = defaultdict(list)
for row in rows:
    measurements[row['protocol'], row['arm'], row['action']].append(row)
summary = []
for (protocol, arm, action), group in sorted(measurements.items()):
    entry = dict(protocol=protocol, arm=arm, action=action, n=len(group))
    for metric in ('task_ms', 'settle_ms', 'first_input_ms', 'style_ms', 'prepaint_ms', 'click_in_trace_ms', 'sync_in_trace_ms'):
        points = sorted(r[metric] for r in group if r[metric] != '')
        entry[metric + '_first'] = group[0][metric]
        entry[metric + '_median'] = round(statistics.median(points), 3) if points else ''
        entry[metric + '_maximum'] = points[-1] if points else ''
    summary.append(entry)
write_csv('processes', [r for r in summary if not r['protocol'].startswith('final')])
write_csv('r94b-processes', [r for r in summary if r['protocol'].startswith('final')])

if args.series != 'r94b':
    legacy_rows = []
    for label in ('swapped-before', 'swapped-after', 'paired1-before', 'paired1-after',
                  'paired2-before', 'paired2-after'):
        legacy_rows.append(dict(sample=label, **trace_metrics(legacy / label / 'narrow1-trace.json')))
    write_csv('r93-first-turn-trace', legacy_rows)

    cpu = []
    for file in sorted(runs.glob('profile-r93/*.cpuprofile')):
        profile = json.loads(file.read_bytes())
        nodes = {n['id']: n for n in profile['nodes']}
        parents = {child: key for key, node in nodes.items() for child in node.get('children', [])}
        counter = Counter()
        for node_id in profile['samples']:
            stack = []
            while node_id is not None:
                stack.append(nodes[node_id]['callFrame']['functionName'])
                node_id = parents.get(node_id)
            counter[' > '.join(stack)] += 1
        cpu.extend(dict(sample=file.stem, count=count, stack=stack) for stack, count in counter.most_common(20))
    write_csv('cpu-samples', cpu)

print(f'{len(rows)} verified actions, {len(incomplete)} incomplete profiles')
for group in sorted({r['protocol'] for r in rows}):
    data = [r for r in rows if r['protocol'] == group]
    print(group, ', '.join(f'{arm}: {sum(r["arm"] == arm for r in data)}'
                          for arm in sorted({r['arm'] for r in data})))
