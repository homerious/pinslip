package main

import (
	"bufio"
	"io"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/windows"
)

var user32 = windows.NewLazySystemDLL("user32.dll")
var setWindowPos = user32.NewProc("SetWindowPos")
var getWindowLong = user32.NewProc("GetWindowLongW")

// 仅随桌面端启动，通过父进程私有 stdin 顺序接收图钉意图。开发模式中间还有 go run。
func startWindowPinPipe() {
	pid, err := strconv.ParseUint(os.Getenv("PINSLIP_WINDOW_OWNER_PID"), 10, 32)
	if err != nil || pid == 0 || os.Getenv("PINSLIP_DESKTOP_TOKEN") == "" {
		return
	}
	go readWindowPins(os.Stdin, uint32(pid), windows.GetWindowThreadProcessId, applyWindowPin)
}

func readWindowPins(in io.Reader, pid uint32, owner func(windows.HWND, *uint32) (uint32, error), apply func(windows.HWND, bool)) {
	s := bufio.NewScanner(in)
	for s.Scan() {
		action, raw, ok := strings.Cut(s.Text(), " ")
		if !ok || (action != "pin" && action != "unpin") {
			continue
		}
		handle, err := strconv.ParseUint(raw, 10, 32)
		if err != nil || handle == 0 {
			continue
		}
		hwnd := windows.HWND(handle)
		var actual uint32
		if tid, err := owner(hwnd, &actual); err != nil || tid == 0 || pid == 0 || actual != pid {
			continue
		}
		apply(hwnd, action == "pin")
	}
}

func applyWindowPin(hwnd windows.HWND, pinned bool) {
	const (
		exStyle       = ^uintptr(19) // GWL_EXSTYLE (-20)
		topmost       = 0x00000008
		noSize        = 0x0001
		noMove        = 0x0002
		noActivate    = 0x0010
		noOwnerZOrder = 0x0200
	)
	// 请求到达前 Electron 可能已自行恢复。避免无意义地重排置顶窗口。
	style, _, _ := getWindowLong.Call(uintptr(hwnd), exStyle)
	if (style&topmost != 0) == pinned {
		return
	}
	after := ^uintptr(0) // HWND_TOPMOST
	if !pinned {
		after = ^uintptr(1) // HWND_NOTOPMOST
	}
	// 部分 Windows 桌面缺少 SWP_NOOWNERZORDER 时返回成功但层级不变。
	// 由 Electron 延迟复查实际标记，不能仅依赖返回值。
	setWindowPos.Call(uintptr(hwnd), after, 0, 0, 0, 0, noMove|noSize|noActivate|noOwnerZOrder)
}
