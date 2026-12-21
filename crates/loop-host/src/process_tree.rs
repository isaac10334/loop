//! Attached child process group guard. On Unix the launcher must put the child in a new process group before attaching.
use std::process::Child;
#[cfg(windows)]
pub struct ProcessTree {
    handle: *mut std::ffi::c_void,
}
#[cfg(windows)]
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(
        attributes: *mut std::ffi::c_void,
        name: *const u16,
    ) -> *mut std::ffi::c_void;
    fn SetInformationJobObject(
        job: *mut std::ffi::c_void,
        class: u32,
        information: *const std::ffi::c_void,
        length: u32,
    ) -> i32;
    fn AssignProcessToJobObject(job: *mut std::ffi::c_void, process: *mut std::ffi::c_void) -> i32;
    fn TerminateJobObject(job: *mut std::ffi::c_void, code: u32) -> i32;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
}
#[cfg(windows)]
impl ProcessTree {
    pub fn attach(child: &Child) -> Result<Self, String> {
        use std::os::windows::io::AsRawHandle;
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, aligned and sized for Win64. The
        // release CLI is Win64; fail rather than silently run an unsupervised child.
        #[cfg(not(target_pointer_width = "64"))]
        {
            let _ = child;
            return Err("E_TOOL_PLATFORM: HK1 requires Win64 process supervision".into());
        }
        #[cfg(target_pointer_width = "64")]
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if handle.is_null() {
                return Err(format!(
                    "E_PROCESS_JOB: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let mut limits = [0u64; 18];
            limits[2] = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if SetInformationJobObject(handle, 9, limits.as_ptr().cast(), 144) == 0
                || AssignProcessToJobObject(handle, child.as_raw_handle()) == 0
            {
                let error = std::io::Error::last_os_error();
                CloseHandle(handle);
                return Err(format!("E_PROCESS_JOB: {error}"));
            }
            Ok(Self { handle })
        }
    }
    pub fn terminate(&self) {
        unsafe {
            TerminateJobObject(self.handle, 1);
        }
    }
}
#[cfg(windows)]
impl Drop for ProcessTree {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.handle);
        }
    }
}
#[cfg(unix)]
pub struct ProcessTree {
    id: i32,
}
#[cfg(unix)]
impl ProcessTree {
    pub fn attach(child: &Child) -> Result<Self, String> {
        Ok(Self {
            id: child.id() as i32,
        })
    }
    pub fn terminate(&self) {
        unsafe extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        unsafe {
            kill(-self.id, 9);
        }
    }
}
#[cfg(not(any(windows, unix)))]
pub struct ProcessTree;
#[cfg(not(any(windows, unix)))]
impl ProcessTree {
    pub fn attach(_child: &Child) -> Result<Self, String> {
        Err("E_TOOL_PLATFORM: process-tree supervision unavailable".into())
    }
    pub fn terminate(&self) {}
}
