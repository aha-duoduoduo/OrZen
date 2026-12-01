#!/bin/bash
# Makes pictures, a video, a sound and a PDF to try the apps' media on, with nothing of the user's
# in them: scripts/media-samples.sh <folder>. Prints what an answer would write to show them.
set -euo pipefail
folder="$1"; mkdir -p "$folder"; cd "$folder"
quiet=(-y -loglevel error)
ffmpeg "${quiet[@]}" -f lavfi -i testsrc2=size=1280x720:rate=30:duration=12 -f lavfi -i sine=frequency=440:duration=12 -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -movflags +faststart demo.mp4
ffmpeg "${quiet[@]}" -f lavfi -i testsrc=size=720x1280:rate=30:duration=4 -c:v libx264 -pix_fmt yuv420p tall.mov
ffmpeg "${quiet[@]}" -f lavfi -i sine=frequency=330:duration=20 -c:a libmp3lame voice.mp3
ffmpeg "${quiet[@]}" -f lavfi -i "gradients=size=2400x1500:c0=0x223355:c1=0xcc6688:x0=0:y0=0:x1=2400:y1=1500:nb_colors=2,format=rgb24" -frames:v 1 wide.png
ffmpeg "${quiet[@]}" -f lavfi -i mandelbrot=size=1600x1600 -frames:v 1 square.png
ffmpeg "${quiet[@]}" -f lavfi -i testsrc=size=900x1400:duration=1 -frames:v 1 phone.png
ffmpeg "${quiet[@]}" -f lavfi -i testsrc=size=320x240:rate=8:duration=2 anim.gif
echo x > notes.zip
python3 - <<'PDF'
objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Count 3 /Kids [3 0 R 5 0 R 7 0 R] >>"]
for page in range(3):
    objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {4 + 2 * page} 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>".encode())
    text = f"BT /F1 36 Tf 72 700 Td (OrZen test page {page + 1}) Tj ET".encode()
    objects.append(b"<< /Length %d >>\nstream\n" % len(text) + text + b"\nendstream")
out = b"%PDF-1.4\n"
offsets = []
for number, body in enumerate(objects, 1):
    offsets.append(len(out))
    out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
table = len(out)
out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1) + b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
out += b"trailer << /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, table)
open("report.pdf", "wb").write(out)
PDF
cat <<ANSWER

这是一段说明文字，下面是三张并排的图片。

![宽图]($PWD/wide.png)

![方图]($PWD/square.png)

![竖图]($PWD/phone.png)

接下来是视频：

![登录流程演示]($PWD/demo.mp4)

竖屏录屏，只给了路径：

\`$PWD/tall.mov\`

音频：

![语音说明]($PWD/voice.mp3)

文档和文件：

![测试报告]($PWD/report.pdf)

![压缩包]($PWD/notes.zip)

动图：

$PWD/anim.gif
ANSWER
