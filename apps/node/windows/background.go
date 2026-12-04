//go:build windows

// Agent Device Cloud's scheduled-task host. Built with the Windows GUI subsystem
// so neither the task nor its Node child allocates a terminal window.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

type configuration struct {
	InstallDirectory string `json:"installDirectory"`
	BinDirectory     string `json:"binDirectory"`
	ServiceDirectory string `json:"serviceDirectory"`
	ConfigPath       string `json:"configPath"`
	LogPath          string `json:"logPath"`
	StatusPath       string `json:"statusPath"`
}

// JOBOBJECT_EXTENDED_LIMIT_INFORMATION, including the platform-aligned basic
// limits and IO counters. Kill-on-close guarantees stop/restart cleans up Node
// and its descendants even when Task Scheduler terminates this host directly.
type jobLimits struct {
	PerProcessUserTime    int64
	PerJobUserTime        int64
	LimitFlags            uint32
	MinimumWorkingSet     uintptr
	MaximumWorkingSet     uintptr
	ActiveProcessLimit    uint32
	Affinity              uintptr
	PriorityClass         uint32
	SchedulingClass       uint32
	IOCounters            [6]uint64
	ProcessMemoryLimit    uintptr
	JobMemoryLimit        uintptr
	PeakProcessMemoryUsed uintptr
	PeakJobMemoryUsed     uintptr
}

var kernel = syscall.NewLazyDLL("kernel32.dll")
var createJob = kernel.NewProc("CreateJobObjectW")
var setJob = kernel.NewProc("SetInformationJobObject")
var assignJob = kernel.NewProc("AssignProcessToJobObject")
var resumeThread = kernel.NewProc("ResumeThread")

func run(c configuration, log *os.File) (int, error) {
	releaseBytes, err := os.ReadFile(filepath.Join(c.InstallDirectory, "current.txt"))
	if err != nil {
		return 1, err
	}
	release := strings.TrimSpace(string(releaseBytes))
	if release == "" || strings.ContainsAny(release, "/\\:") || release == "." || release == ".." {
		return 1, fmt.Errorf("invalid installed release")
	}
	directory := filepath.Join(c.InstallDirectory, "releases", release)
	node := filepath.Join(directory, "runtime", "bin", "node.exe")
	bundle := filepath.Join(directory, "lib", "adc-node.mjs")
	for _, path := range []string{node, bundle} {
		if _, err := os.Stat(path); err != nil {
			return 1, err
		}
	}
	for key, value := range map[string]string{
		"ADC_INSTALL_DIR": c.InstallDirectory, "ADC_BIN_DIR": c.BinDirectory,
		"ADC_SERVICE_DIR": c.ServiceDirectory, "ADC_NODE_CONFIG": c.ConfigPath,
		"ADC_RELEASE": release, "ADC_SERVICE_STATUS_FILE": c.StatusPath,
	} {
		if err := os.Setenv(key, value); err != nil {
			return 1, err
		}
	}
	os.Setenv("PATH", c.BinDirectory+";"+os.Getenv("PATH"))

	job, _, callErr := createJob.Call(0, 0)
	if job == 0 {
		return 1, fmt.Errorf("create background process job: %w", callErr)
	}
	defer syscall.CloseHandle(syscall.Handle(job))
	limits := jobLimits{LimitFlags: 0x2000} // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	ok, _, callErr := setJob.Call(job, 9, uintptr(unsafe.Pointer(&limits)), unsafe.Sizeof(limits))
	if ok == 0 {
		return 1, fmt.Errorf("configure background process job: %w", callErr)
	}
	input, err := os.Open(os.DevNull)
	if err != nil {
		return 1, err
	}
	defer input.Close()
	for _, file := range []*os.File{input, log} {
		if err := syscall.SetHandleInformation(syscall.Handle(file.Fd()), syscall.HANDLE_FLAG_INHERIT, syscall.HANDLE_FLAG_INHERIT); err != nil {
			return 1, err
		}
	}
	app, err := syscall.UTF16PtrFromString(node)
	if err != nil {
		return 1, err
	}
	command, err := syscall.UTF16PtrFromString(syscall.EscapeArg(node) + " " + syscall.EscapeArg(bundle) + " run")
	if err != nil {
		return 1, err
	}
	cwd, err := syscall.UTF16PtrFromString(directory)
	if err != nil {
		return 1, err
	}
	environment := utf16.Encode([]rune(strings.Join(os.Environ(), "\x00") + "\x00\x00"))
	info := syscall.StartupInfo{
		Flags:    syscall.STARTF_USESTDHANDLES | syscall.STARTF_USESHOWWINDOW,
		StdInput: syscall.Handle(input.Fd()), StdOutput: syscall.Handle(log.Fd()), StdErr: syscall.Handle(log.Fd()),
	}
	info.Cb = uint32(unsafe.Sizeof(info))
	var process syscall.ProcessInformation
	// Suspend until job assignment completes: no child can escape cleanup by
	// spawning a descendant before it belongs to the job.
	const flags = 0x08000000 | 0x00000004 | 0x00000400 // NO_WINDOW | SUSPENDED | UNICODE_ENVIRONMENT
	if err := syscall.CreateProcess(app, command, nil, nil, true, flags, &environment[0], cwd, &info, &process); err != nil {
		return 1, err
	}
	defer syscall.CloseHandle(process.Process)
	defer syscall.CloseHandle(process.Thread)
	ok, _, callErr = assignJob.Call(job, uintptr(process.Process))
	if ok == 0 {
		syscall.TerminateProcess(process.Process, 1)
		return 1, fmt.Errorf("assign background process job: %w", callErr)
	}
	resumed, _, callErr := resumeThread.Call(uintptr(process.Thread))
	if uint32(resumed) == 0xffffffff {
		return 1, fmt.Errorf("resume background process: %w", callErr)
	}
	if _, err := syscall.WaitForSingleObject(process.Process, syscall.INFINITE); err != nil {
		return 1, err
	}
	var exitCode uint32
	if err := syscall.GetExitCodeProcess(process.Process, &exitCode); err != nil {
		return 1, err
	}
	return int(exitCode), nil
}

func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	content, err := os.ReadFile(os.Args[1])
	if err != nil {
		os.Exit(2)
	}
	var config configuration
	if err := json.Unmarshal(content, &config); err != nil {
		os.Exit(2)
	}
	for _, path := range []string{config.InstallDirectory, config.BinDirectory, config.ServiceDirectory, config.ConfigPath, config.LogPath, config.StatusPath} {
		if !filepath.IsAbs(path) {
			os.Exit(2)
		}
	}
	log, err := os.OpenFile(config.LogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
	if err != nil {
		os.Exit(1)
	}
	exitCode, err := run(config, log)
	if err != nil {
		fmt.Fprintln(log, "Background startup failed:", err)
	}
	log.Close()
	os.Exit(exitCode)
}
