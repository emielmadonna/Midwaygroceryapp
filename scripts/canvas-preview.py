import sys, re
src, out = sys.argv[1], sys.argv[2]
s = open(src).read()
BLOBS = {
    '542fc40d': '/assets/midway-logo.png', 'ca015339': '/images/store-snow.jpg',
    '634f1741': '/images/exterior-wide.jpg', '1acd186f': '/images/store-dusk.jpg', '712120723e': '/api/public/live-cam.jpg',
}
def blob(m):
    h = m.group(1)
    for k, v in BLOBS.items():
        if h.startswith(k): return v
    return '/images/store-snow.jpg'
s = re.sub(r'/_blob/([0-9a-f]+)', blob, s)
head = s[s.index('<helmet>') + 8:s.index('</helmet>')]
body = s[s.index('<div class="dc-body'):s.index('<script type="text/x-dc"')]
js = s[s.index('data-dc-script'):]
js = js[js.index('>') + 1:js.index('</script>')]
page = f'''<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">{head}
<style>.dc-body{{min-height:100vh}}</style></head><body style="margin:0">{body}
<script>class DCLogic{{}}
{js}
new Component().componentDidMount();</script></body></html>'''
open(out, 'w').write(page)
print('ok', len(page))
