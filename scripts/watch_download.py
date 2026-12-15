"""Report file completion without transporting file data or relying on a delay."""
import ctypes
import os
import struct
import sys
import subprocess
import time

IN_CLOSE_WRITE = 0x00000008
IN_MOVED_TO = 0x00000080
event = struct.Struct("iIII")


def check(result):
    if result < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return result


def watch(directory, filename):
    libc = ctypes.CDLL(None, use_errno=True)
    fd = check(libc.inotify_init1(os.O_CLOEXEC))
    mask = IN_CLOSE_WRITE | IN_MOVED_TO
    check(libc.inotify_add_watch(fd, os.fsencode(directory), mask))
    print("ready", flush=True)
    while True:
        batch = os.read(fd, 65536)
        offset = 0
        while offset < len(batch):
            _, flags, _, length = event.unpack_from(batch, offset)
            offset += event.size
            name = batch[offset:offset + length].rstrip(b"\x00")
            offset += length
            if flags & mask and name == os.fsencode(filename):
                print("done", flush=True)
                return


def watch_macos(directory, filename):
    path = os.path.join(directory, filename)
    print("ready", flush=True)
    previous = None
    while True:
        time.sleep(0.5)
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            previous = None
            continue
        current = (info.st_ino, info.st_size, info.st_mtime_ns)
        if current == previous:
            result = subprocess.run(
                ["/usr/sbin/lsof", "-t", "--", path],
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=5
            )
            if result.returncode == 1 and not result.stderr:
                print("done", flush=True)
                return
        previous = current


if __name__ == "__main__":
    observer = watch_macos if sys.platform == "darwin" else watch
    observer(*sys.argv[1:])
