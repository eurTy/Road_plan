//go:build !windows

package main

import "os/exec"

func configureConversionProcess(*exec.Cmd) {}
