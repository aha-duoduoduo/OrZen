# 语音输入与识别插件

在 Mac 上左键按住输入框说话，说的话边识别边进输入框，松开后是最终的文字；设置里打开“说完直接发送”时，文字随即发出。

识别不在 App 里做，而是交给一台主机的 Host 上的识别插件。OrZen 没有内置任何识别服务：用哪家的接口、还是本机的模型，都写成一个插件放进那台主机的插件文件夹。

## 怎样连起来

- 设置的“语音输入”里选识别用的主机（默认是这台 Mac 自己），那台主机有几个插件时再选用哪一个。每台设备各选各的。
- 按下时 App 就让那台 Host 启动插件，省掉开头的等待；只是轻点的话随即停掉。
- 说话时 App 每 0.1 秒把这段声音发给 Host，Host 写进插件的标准输入。
- 插件每往标准输出写一行，Host 就把这一行传回 App，替换输入框里上一版的文字。
- 松开后 Host 关掉插件的标准输入。插件写完最后一行、正常退出，这一行就是最终的文字。

声音和文字都走 App 与那台 Host 之间已有的连接，不在别处经过。

## 插件的规矩

**放在哪里。** 插件文件夹在 Host 的数据目录里：

- Mac：`~/Library/Application Support/<Host 的文件夹>/extension-data/voice/`（Mac 的设置里没有插件时有“打开插件文件夹”）
- 其他系统：`~/.local/share/orzen-host/extension-data/voice/`（设了 `XDG_DATA_HOME` 时在它下面）

一个插件是文件夹里一个能运行的程序（有执行权限，名字不以点开头，设置里显示去掉扩展名的文件名），或者一个子文件夹，里面有能运行的程序 `run`（显示子文件夹的名字）。放进去、删掉都马上生效，不用重启 Host。程序在它所在的文件夹里运行。

**输入。** 标准输入是 16 kHz、单声道、16 位有符号整数、小端的原始声音，没有文件头。说话时陆续到来，松开后输入关闭。

**输出。** 每行是到目前为止识别出的全部文字，不是新增的部分：后一行替换前一行。可以边听边写，也可以只在输入关闭后写一行。退出前写的最后一行是最终的文字；什么都没写就是没有文字。

**失败。** 以非零状态退出算失败，App 显示错误输出的最后一行，所以那一行写给人看的原因，例如“密钥不对”。

**时限与取消。** 输入关闭后要在 15 秒内退出，否则 Host 结束它并告诉 App 没有及时结束。用户作废这次说话，或者 15 秒没有新的声音（App 断开了），Host 直接结束它（先发终止信号，1 秒后强制结束），这时写出的文字都不再用。

**密钥。** 插件需要的密钥、地址、模型文件都由插件自己保管，例如放在它的子文件夹里。Host 不读也不传这些。

## 示例

### 只在最后出一行：交给本机命令行的识别程序

把声音先存下来，输入关闭后交给一个只认整段文件的识别程序。下面用 `whisper-cli`（whisper.cpp 的命令行）为例，模型文件放在插件自己的文件夹里。

`voice/whisper/run`：

```sh
#!/bin/sh
# 整段识别：收完声音再识别，只写一行最终文字。
set -e
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# 原始声音加上文件头，存成 WAV。
sox -t raw -r 16000 -e signed -b 16 -c 1 - "$tmp/said.wav"
whisper-cli -m "$here/ggml-small.bin" -l auto -nt -np -f "$tmp/said.wav" | tr -d '\n'
echo
```

记得给它执行权限：`chmod +x run`。

### 边听边出：按小段送给流式接口

一边读声音一边送给服务，服务每回来一版就写一行。下面的 Python 骨架里，`Recognizer` 换成所用服务自己的客户端；密钥从插件文件夹里的 `key` 文件读。

`voice/streaming/run`：

```python
#!/usr/bin/env python3
"""边听边识别：每 0.1 秒的声音送给服务，服务给出的到目前为止的全部文字各写一行。"""
import pathlib
import sys

KEY = (pathlib.Path(__file__).parent / "key").read_text().strip()
CHUNK = 3200  # 0.1 秒：16000 次采样每秒 × 2 字节


class Recognizer:
    """换成所用服务的客户端：feed 送一段声音，返回到目前为止的全部文字；finish 返回最终文字。"""

    def __init__(self, key):
        self.key = key

    def feed(self, sound: bytes) -> str:
        raise NotImplementedError

    def finish(self) -> str:
        raise NotImplementedError


def main():
    recognizer = Recognizer(KEY)
    shown = ""
    while chunk := sys.stdin.buffer.read(CHUNK):
        words = recognizer.feed(chunk)
        if words and words != shown:
            shown = words
            print(words, flush=True)
    print(recognizer.finish(), flush=True)


try:
    main()
except Exception as error:  # 最后一行错误输出显示给用户
    print(f"识别失败：{error}", file=sys.stderr)
    sys.exit(1)
```

## 自己试一试

不经过 App，也能用一段录音检查插件守不守规矩：

```sh
ffmpeg -i 一段录音.m4a -f s16le -ar 16000 -ac 1 - | ./run
```

应当看到一行行变长的文字，最后一行是整句，退出状态是 0。

## 实现

- Host：`Host/src/extensions/voice/index.ts`（方法 `voice.plugins`、`voice.start`、`voice.audio`、`voice.end`、`voice.cancel`；推给发起连接的事件 `text`、`done`、`failed`），测试在 `Host/test/voice.test.ts`。
- App：`OrZenVoice/`。`Shared/` 是共用的：一次按住的状态（`VoiceDictation`）、录音、经 Host 识别（`VoiceHost.swift`：把麦克风的声音转成 16 kHz 16 位、每 0.1 秒发一次）、设置（`VoicePreferences`、`VoiceSettingsModel`）、输入框外的波纹；`Mac/` 接到 Mac 的输入框与设置页。
