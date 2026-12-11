package main

import (
	"os"
	"syscall"
	"unsafe"
)

func mapRoadView(file *os.File, size int) (*roadMapping, error) {
	handle, err := syscall.CreateFileMapping(syscall.Handle(file.Fd()), nil, syscall.PAGE_READONLY, 0, 0, nil)
	if err != nil {
		return nil, err
	}
	// The view retains its own reference to the mapping after the handle closes.
	defer syscall.CloseHandle(handle)

	addr, err := syscall.MapViewOfFile(handle, syscall.FILE_MAP_READ, 0, 0, uintptr(size))
	if err != nil {
		return nil, err
	}
	return &roadMapping{
		data:  roadViewBytes(addr, size),
		unmap: func() error { return syscall.UnmapViewOfFile(addr) },
	}, nil
}

func roadViewBytes(addr uintptr, size int) []byte {
	// MapViewOfFile returns an address outside the Go heap. Interpret those
	// pointer bits without deriving a pointer from Go-managed memory.
	return unsafe.Slice(*(**byte)(unsafe.Pointer(&addr)), size)
}
