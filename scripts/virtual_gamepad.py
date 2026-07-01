#!/usr/bin/env python3
import argparse
import fcntl
import json
import os
import struct
import sys
import time

IOC_NRBITS = 8
IOC_TYPEBITS = 8
IOC_SIZEBITS = 14
IOC_DIRBITS = 2

IOC_NRSHIFT = 0
IOC_TYPESHIFT = IOC_NRSHIFT + IOC_NRBITS
IOC_SIZESHIFT = IOC_TYPESHIFT + IOC_TYPEBITS
IOC_DIRSHIFT = IOC_SIZESHIFT + IOC_SIZEBITS

IOC_NONE = 0
IOC_WRITE = 1

EV_SYN = 0x00
EV_KEY = 0x01
EV_ABS = 0x03
SYN_REPORT = 0

ABS_X = 0x00
ABS_Y = 0x01
ABS_Z = 0x02
ABS_RX = 0x03
ABS_RY = 0x04
ABS_HAT0X = 0x10
ABS_HAT0Y = 0x11

BTN_A = 0x130
BTN_B = 0x131
BTN_X = 0x133
BTN_Y = 0x134
BTN_TL = 0x136
BTN_TR = 0x137
BTN_SELECT = 0x13A
BTN_START = 0x13B
BTN_MODE = 0x13C
BTN_THUMBL = 0x13D
BTN_THUMBR = 0x13E

BUS_USB = 0x03
UINPUT_IOCTL_BASE = ord("U")


def _IOC(direction, ioctl_type, nr, size):
    return (
        (direction << IOC_DIRSHIFT)
        | (ioctl_type << IOC_TYPESHIFT)
        | (nr << IOC_NRSHIFT)
        | (size << IOC_SIZESHIFT)
    )


def _IO(ioctl_type, nr):
    return _IOC(IOC_NONE, ioctl_type, nr, 0)


def _IOW(ioctl_type, nr, size):
    return _IOC(IOC_WRITE, ioctl_type, nr, size)


UI_DEV_CREATE = _IO(UINPUT_IOCTL_BASE, 1)
UI_DEV_DESTROY = _IO(UINPUT_IOCTL_BASE, 2)
UI_DEV_SETUP = _IOW(UINPUT_IOCTL_BASE, 3, struct.calcsize("HHHH80sI"))
UI_ABS_SETUP = _IOW(UINPUT_IOCTL_BASE, 4, struct.calcsize("H2xiiiiii"))
UI_SET_EVBIT = _IOW(UINPUT_IOCTL_BASE, 100, struct.calcsize("i"))
UI_SET_KEYBIT = _IOW(UINPUT_IOCTL_BASE, 101, struct.calcsize("i"))
UI_SET_ABSBIT = _IOW(UINPUT_IOCTL_BASE, 103, struct.calcsize("i"))


def axis_from_bools(negative, positive, full_scale):
    if negative and not positive:
        return -full_scale
    if positive and not negative:
        return full_scale
    return 0


class VirtualGamepad:
    def __init__(self, path, name):
        self.path = path
        self.name = name.encode("utf-8")[:80]
        self.fd = None
        self.state = {}

    def setup(self):
        self.fd = os.open(self.path, os.O_WRONLY | os.O_NONBLOCK)

        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_KEY)
        fcntl.ioctl(self.fd, UI_SET_EVBIT, EV_ABS)

        for key_code in [
            BTN_A,
            BTN_B,
            BTN_X,
            BTN_Y,
            BTN_TL,
            BTN_TR,
            BTN_SELECT,
            BTN_START,
            BTN_MODE,
            BTN_THUMBL,
            BTN_THUMBR,
        ]:
            fcntl.ioctl(self.fd, UI_SET_KEYBIT, key_code)

        for axis_code in [ABS_X, ABS_Y, ABS_Z, ABS_RX, ABS_RY, ABS_HAT0X, ABS_HAT0Y]:
            fcntl.ioctl(self.fd, UI_SET_ABSBIT, axis_code)

        setup = struct.pack(
            "HHHH80sI",
            BUS_USB,
            0x045E,
            0x028E,
            0x0114,
            self.name.ljust(80, b"\0"),
            0,
        )
        fcntl.ioctl(self.fd, UI_DEV_SETUP, setup)

        for axis_code in [ABS_X, ABS_Y, ABS_RX, ABS_RY]:
            abs_setup = struct.pack("H2xiiiiii", axis_code, 0, -32768, 32767, 0, 4096, 0)
            fcntl.ioctl(self.fd, UI_ABS_SETUP, abs_setup)

        abs_setup = struct.pack("H2xiiiiii", ABS_Z, 0, 0, 32767, 0, 0, 0)
        fcntl.ioctl(self.fd, UI_ABS_SETUP, abs_setup)

        for axis_code in [ABS_HAT0X, ABS_HAT0Y]:
            abs_setup = struct.pack("H2xiiiiii", axis_code, 0, -1, 1, 0, 0, 0)
            fcntl.ioctl(self.fd, UI_ABS_SETUP, abs_setup)

        fcntl.ioctl(self.fd, UI_DEV_CREATE)
        time.sleep(0.35)
        self.state = self.neutral_state()
        self.flush_state(self.state, force=True)

    def neutral_state(self):
        return {
            "buttons": {
                BTN_A: 0,
                BTN_B: 0,
                BTN_X: 0,
                BTN_Y: 0,
                BTN_TL: 0,
                BTN_TR: 0,
                BTN_SELECT: 0,
                BTN_START: 0,
                BTN_MODE: 0,
                BTN_THUMBL: 0,
                BTN_THUMBR: 0,
            },
            "axes": {
                ABS_X: 0,
                ABS_Y: 0,
                ABS_Z: 0,
                ABS_RX: 0,
                ABS_RY: 0,
                ABS_HAT0X: 0,
                ABS_HAT0Y: 0,
            },
        }

    def translate(self, payload):
        left = bool(payload.get("left"))
        right = bool(payload.get("right"))
        up = bool(payload.get("up"))
        down = bool(payload.get("down"))
        return {
            "buttons": {
                BTN_A: 1 if payload.get("a") else 0,
                BTN_B: 0,
                BTN_X: 1 if payload.get("b") else 0,
                BTN_Y: 0,
                BTN_TL: 1 if payload.get("l") else 0,
                BTN_TR: 1 if payload.get("r") else 0,
                BTN_SELECT: 0,
                BTN_START: 1 if payload.get("start") else 0,
                BTN_MODE: 0,
                BTN_THUMBL: 0,
                BTN_THUMBR: 0,
            },
            "axes": {
                ABS_X: axis_from_bools(left, right, 32767),
                ABS_Y: axis_from_bools(up, down, 32767),
                ABS_Z: 32767 if payload.get("z") else 0,
                ABS_RX: 0,
                ABS_RY: 0,
                ABS_HAT0X: axis_from_bools(left, right, 1),
                ABS_HAT0Y: axis_from_bools(up, down, 1),
            },
        }

    def emit(self, event_type, code, value):
        seconds = int(time.time())
        micros = int((time.time() - seconds) * 1_000_000)
        os.write(self.fd, struct.pack("llHHi", seconds, micros, event_type, code, value))

    def flush_state(self, next_state, force=False):
        current_buttons = self.state["buttons"]
        current_axes = self.state["axes"]
        dirty = False

        for code, value in next_state["buttons"].items():
            if force or current_buttons.get(code) != value:
                self.emit(EV_KEY, code, value)
                dirty = True

        for code, value in next_state["axes"].items():
            if force or current_axes.get(code) != value:
                self.emit(EV_ABS, code, value)
                dirty = True

        if dirty or force:
            self.emit(EV_SYN, SYN_REPORT, 0)
            self.state = next_state

    def close(self):
        if self.fd is None:
            return
        try:
            self.flush_state(self.neutral_state(), force=True)
            fcntl.ioctl(self.fd, UI_DEV_DESTROY)
        finally:
            os.close(self.fd)
            self.fd = None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--uinput", required=True)
    parser.add_argument("--name", required=True)
    args = parser.parse_args()

    pad = VirtualGamepad(args.uinput, args.name)
    try:
        pad.setup()
        print("READY", flush=True)
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            message = json.loads(line)
            if message.get("type") == "stop":
                break
            if message.get("type") == "state":
                pad.flush_state(pad.translate(message.get("state") or {}))
    finally:
        pad.close()


if __name__ == "__main__":
    main()
