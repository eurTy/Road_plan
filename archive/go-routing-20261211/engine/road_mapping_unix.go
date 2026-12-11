//go:build aix || darwin || dragonfly || freebsd || linux || netbsd || openbsd || solaris

package main

import (
	"os"
	"syscall"
)

func mapRoadView(file *os.File, size int) (*roadMapping, error) {
	view, err := syscall.Mmap(int(file.Fd()), 0, size, syscall.PROT_READ, syscall.MAP_SHARED)
	if err != nil {
		return nil, err
	}
	return &roadMapping{
		data:  view,
		unmap: func() error { return syscall.Munmap(view) },
	}, nil
}
