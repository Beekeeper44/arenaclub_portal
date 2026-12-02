# Rebuilds index.html from src/template.html by inlining the logo and demo slab images.
import base64, pathlib
root = pathlib.Path(__file__).parent
b64 = lambda p: base64.b64encode((root / p).read_bytes()).decode()
s = (root / 'src/template.html').read_text()
s = s.replace('LOGO_SRC', 'data:image/png;base64,' + b64('assets/logo.png'))
s = s.replace('DEMO_SRC', 'data:image/jpeg;base64,' + b64('assets/demo-pikachu-expedition.jpg'))
for i in range(1, 9):
    s = s.replace(f"'IMG_C{i}'", f"'data:image/jpeg;base64,{b64(f'assets/c{i}.jpg')}'")
(root / 'index.html').write_text(s)
print('index.html', len(s))
