//! Audio output-device enumeration and default-device switching, backing the
//! "switch output device" global-hotkey action.
//!
//! This is a Windows-only OS concern, so it lives here in the shell rather than
//! in the pure `fastpeq-core` crate. Enumeration uses the documented Core Audio
//! `IMMDeviceEnumerator`; setting the default endpoint uses the **undocumented**
//! `IPolicyConfig` COM interface — the same mechanism nircmd / SoundVolumeView /
//! AudioSwitcher rely on, stable since Windows 7. We declare it by hand because
//! it isn't part of the public Windows metadata that `windows-bindgen` generates
//! the rest of our Win32 bindings (`crate::win32`) from.
//!
//! The non-Windows build provides stubs so the crate still compiles and tests
//! stay green off-Windows, mirroring `fastpeq_core::apo::env::detect`.

use serde::Serialize;

/// A render (output) audio endpoint, as shown in the device picker.
#[derive(Serialize, Clone, Debug)]
pub struct AudioDevice {
    /// Stable MMDevice endpoint id, e.g. `"{0.0.0.00000000}.{guid}"`. This is
    /// what a hotkey binding stores, so it survives unplug/replug of the device.
    pub id: String,
    /// Friendly name, e.g. `"Speakers (Realtek(R) Audio)"`.
    pub name: String,
    /// Whether this is the current default render device (the `eConsole` role).
    pub is_default: bool,
}

#[cfg(windows)]
mod imp {
    // The hand-declared IPolicyConfig mirrors the COM interface's PascalCase
    // method names (and the macro generates matching vtable items), so the
    // standard snake_case lint doesn't apply here.
    #![allow(non_snake_case)]

    use super::AudioDevice;
    use crate::win32::{
        CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
        CoUninitialize, DEVICE_STATE_ACTIVE, EDataFlow, ERole, IMMDevice, IMMDeviceEnumerator,
        IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator,
        PKEY_Device_FriendlyName, PROPERTYKEY, PROPVARIANT, PropVariantClear, STGM_READ, VT_LPWSTR,
        eCommunications, eConsole, eMultimedia, eRender,
    };
    use core::ffi::c_void;
    use windows_core::{Error, GUID, HRESULT, IUnknown, PCWSTR, PWSTR, implement, interface};

    /// What the notification callbacks return: Core Audio expects success.
    const S_OK: HRESULT = HRESULT(0);

    /// CLSID of the policy-config class object that implements `IPolicyConfig`.
    const CLSID_POLICY_CONFIG: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);

    /// The undocumented `IPolicyConfig`. Only `SetDefaultEndpoint` is called; the
    /// ten methods before it exist purely to place that method at the correct
    /// vtable slot (COM dispatches by slot, so order and count must match the
    /// real interface). Their signatures are placeholders — never invoked.
    #[interface("f8679f50-850a-41cf-9c72-430f290290c8")]
    unsafe trait IPolicyConfig: IUnknown {
        unsafe fn GetMixFormat(&self, _id: PCWSTR, _fmt: *mut *mut c_void) -> HRESULT;
        unsafe fn GetDeviceFormat(&self, _id: PCWSTR, _def: i32, _fmt: *mut *mut c_void)
        -> HRESULT;
        unsafe fn ResetDeviceFormat(&self, _id: PCWSTR) -> HRESULT;
        unsafe fn SetDeviceFormat(
            &self,
            _id: PCWSTR,
            _ep: *mut c_void,
            _mix: *mut c_void,
        ) -> HRESULT;
        unsafe fn GetProcessingPeriod(
            &self,
            _id: PCWSTR,
            _def: i32,
            _def_period: *mut i64,
            _min_period: *mut i64,
        ) -> HRESULT;
        unsafe fn SetProcessingPeriod(&self, _id: PCWSTR, _period: *mut i64) -> HRESULT;
        unsafe fn GetShareMode(&self, _id: PCWSTR, _mode: *mut c_void) -> HRESULT;
        unsafe fn SetShareMode(&self, _id: PCWSTR, _mode: *mut c_void) -> HRESULT;
        unsafe fn GetPropertyValue(
            &self,
            _id: PCWSTR,
            _store: i32,
            _key: *const c_void,
            _value: *mut c_void,
        ) -> HRESULT;
        unsafe fn SetPropertyValue(
            &self,
            _id: PCWSTR,
            _store: i32,
            _key: *const c_void,
            _value: *mut c_void,
        ) -> HRESULT;
        /// Make `device_id` the default for the given role (eConsole / eMultimedia
        /// / eCommunications). This is the one method we actually use.
        unsafe fn SetDefaultEndpoint(&self, device_id: PCWSTR, role: ERole) -> HRESULT;
        unsafe fn SetEndpointVisibility(&self, _id: PCWSTR, _visible: i32) -> HRESULT;
    }

    /// Initializes COM (MTA) for the current call and undoes it on drop, so each
    /// command is self-contained regardless of which worker thread runs it.
    struct ComGuard {
        owned: bool,
    }

    impl ComGuard {
        fn new() -> Self {
            // SAFETY: standard COM init. S_FALSE means COM was already initialized
            // on this thread (we still pair an uninit); RPC_E_CHANGED_MODE means
            // it was initialized as STA elsewhere — fine, we just don't own it.
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED as u32) };
            ComGuard { owned: hr.is_ok() }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.owned {
                // SAFETY: balances the successful CoInitializeEx above.
                unsafe { CoUninitialize() };
            }
        }
    }

    /// The value a COM call writes through its out-pointer, or the call's error.
    fn out_value<T: Default>(call: impl FnOnce(*mut T) -> HRESULT) -> windows_core::Result<T> {
        let mut value = T::default();
        call(&mut value).map(|| value)
    }

    /// [`out_value`] for calls that return an interface. A null pointer from a call
    /// that reported success counts as an error too.
    fn out_interface<T>(call: impl FnOnce(*mut Option<T>) -> HRESULT) -> windows_core::Result<T> {
        out_value(call)?.ok_or_else(Error::empty)
    }

    /// The endpoint id of a device.
    ///
    /// SAFETY: COM must be initialized on the calling thread.
    unsafe fn device_id(device: &IMMDevice) -> windows_core::Result<String> {
        // SAFETY: COM is initialized (caller contract), and `GetId` hands over a
        // COM-allocated, NUL-terminated string.
        unsafe { out_value(|id| device.GetId(id)).map(|id| take_pwstr(id)) }
    }

    /// Read a `PWSTR` returned by Core Audio into an owned `String` and free the
    /// COM-allocated buffer.
    ///
    /// SAFETY: `p` must be a valid, COM-allocated, NUL-terminated wide string
    /// (e.g. from `IMMDevice::GetId`); ownership transfers here.
    unsafe fn take_pwstr(p: PWSTR) -> String {
        if p.is_null() {
            return String::new();
        }
        // SAFETY: per the contract above, `p` is a valid COM-allocated wide
        // string whose ownership we now hold and free here.
        unsafe {
            let s = p.to_string().unwrap_or_default();
            CoTaskMemFree(p.0.cast::<c_void>());
            s
        }
    }

    /// A `PROPVARIANT` we own, cleared on drop. The generated binding is a
    /// plain struct, so freeing what it points to (the friendly name's wide
    /// string) is up to us.
    struct PropVariant(PROPVARIANT);

    impl Drop for PropVariant {
        fn drop(&mut self) {
            // SAFETY: the value came from `IPropertyStore::GetValue`, is owned
            // by this guard alone, and is cleared exactly once, here.
            let _ = unsafe { PropVariantClear(&mut self.0) };
        }
    }

    /// The endpoint's non-empty friendly name, e.g. `"Speakers (Realtek(R)
    /// Audio)"`.
    ///
    /// SAFETY: COM must be initialized on the calling thread.
    unsafe fn friendly_name(device: &IMMDevice) -> Option<String> {
        // SAFETY: COM is initialized (caller contract). PKEY_Device_FriendlyName
        // is a VT_LPWSTR PROPVARIANT, so `pwszVal` is only read after checking
        // `vt`; the guard frees the string after it's copied into a `String`.
        unsafe {
            let store = out_interface(|p| device.OpenPropertyStore(STGM_READ as u32, p)).ok()?;
            let prop =
                PropVariant(out_value(|p| store.GetValue(&PKEY_Device_FriendlyName, p)).ok()?);
            let value = &prop.0.Anonymous.Anonymous;
            if value.vt != VT_LPWSTR as u16 {
                return None;
            }
            value
                .Anonymous
                .pwszVal
                .to_string()
                .ok()
                .filter(|s| !s.is_empty())
        }
    }

    pub fn list_devices() -> Result<Vec<AudioDevice>, String> {
        let _com = ComGuard::new();
        // SAFETY: all calls below are guarded by the COM init above and operate on
        // interfaces we own; raw pointers come straight from Core Audio.
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL as u32)
                    .map_err(|e| e.to_string())?;

            // The current default; used only to flag the active row. A missing
            // default (no output at all) is not an error.
            let default_id =
                out_interface(|p| enumerator.GetDefaultAudioEndpoint(eRender, eConsole, p))
                    .and_then(|d| device_id(&d))
                    .unwrap_or_default();

            let collection = out_interface(|p| {
                enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE as u32, p)
            })
            .map_err(|e| e.to_string())?;
            let count = out_value(|p| collection.GetCount(p)).map_err(|e| e.to_string())?;

            let mut out = Vec::with_capacity(count as usize);
            for i in 0..count {
                let device = out_interface(|p| collection.Item(i, p)).map_err(|e| e.to_string())?;
                let id = device_id(&device).map_err(|e| e.to_string())?;
                let name = friendly_name(&device).unwrap_or_else(|| id.clone());
                let is_default = !id.is_empty() && id == default_id;
                out.push(AudioDevice {
                    id,
                    name,
                    is_default,
                });
            }
            Ok(out)
        }
    }

    pub fn set_default(id: &str) -> Result<(), String> {
        let _com = ComGuard::new();
        let id_w: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: COM is initialized; `id_w` outlives every call below; the
        // policy-config object is created and used on this thread only.
        unsafe {
            let policy: IPolicyConfig =
                CoCreateInstance(&CLSID_POLICY_CONFIG, None, CLSCTX_ALL as u32)
                    .map_err(|e| e.to_string())?;
            // Set all three roles so both the default and default-communication
            // device follow, matching what users expect from device switchers.
            for role in [eConsole, eMultimedia, eCommunications] {
                policy
                    .SetDefaultEndpoint(PCWSTR(id_w.as_ptr()), role)
                    .ok()
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    /// The id and friendly name of the current default render endpoint, without
    /// enumerating every device. Cheap enough to call from the offload reconciler
    /// and the APO endpoint check (both only need to notice when the active
    /// output *changes*).
    pub fn default_output() -> Option<(String, String)> {
        let _com = ComGuard::new();
        // SAFETY: guarded by the COM init above; the endpoint is owned here, and
        // its id and friendly name are read like in `list_devices`.
        unsafe {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL as u32).ok()?;
            let device =
                out_interface(|p| enumerator.GetDefaultAudioEndpoint(eRender, eConsole, p)).ok()?;
            let id = device_id(&device).ok()?;
            let name = friendly_name(&device)?;
            Some((id, name))
        }
    }

    /// The friendly name of the current default render endpoint. The offload
    /// reconciler's cache key, so it stays a distinct entry point.
    pub fn default_output_name() -> Option<String> {
        default_output().map(|(_, name)| name)
    }

    /// Register an OS callback that runs `on_change` whenever the default
    /// render endpoint changes — the user switching output in Windows
    /// settings, an unplug promoting another device, or our own
    /// [`set_default`]. Event-driven (Core Audio's `IMMNotificationClient`),
    /// so no polling; a burst of notifications (one per role on a normal
    /// switch, rapid re-switches) is coalesced until 250 ms of quiet and
    /// `on_change` runs once, on a dedicated thread. Registration failure is
    /// logged and otherwise ignored — the focus-triggered reconcile remains
    /// as the fallback.
    pub fn watch_default_output(on_change: impl Fn() + Send + 'static) {
        let spawned = std::thread::Builder::new()
            .name("fastpeq-audio-watch".into())
            .spawn(move || {
                let _com = ComGuard::new();
                let (tx, rx) = std::sync::mpsc::channel::<()>();
                // SAFETY: COM is initialized; the enumerator and the registered
                // client live on this thread's stack for the process lifetime
                // (the loop below never exits), so the registration stays valid —
                // mirroring the never-dropped HidApi.
                let registered = unsafe {
                    CoCreateInstance::<_, IMMDeviceEnumerator>(
                        &MMDeviceEnumerator,
                        None,
                        CLSCTX_ALL as u32,
                    )
                    .and_then(|enumerator| {
                        let client: IMMNotificationClient = OutputWatcher { tx }.into();
                        enumerator
                            .RegisterEndpointNotificationCallback(&client)
                            .ok()
                            .map(|()| (enumerator, client))
                    })
                };
                let _keep_alive = match registered {
                    Ok(pair) => pair,
                    Err(e) => {
                        eprintln!("fastpeq: default-output watch unavailable: {e}");
                        return;
                    }
                };
                while rx.recv().is_ok() {
                    // Coalesce the burst: wait until no notification for 250 ms.
                    while rx
                        .recv_timeout(std::time::Duration::from_millis(250))
                        .is_ok()
                    {}
                    on_change();
                }
            });
        if let Err(e) = spawned {
            eprintln!("fastpeq: could not start the default-output watch: {e}");
        }
    }

    /// The `IMMNotificationClient` behind [`watch_default_output`]: forwards
    /// console-render default changes to the watcher thread and ignores the
    /// rest. Invoked by MMDevAPI on its own threads, so it only touches the
    /// (thread-safe) channel sender.
    #[implement(IMMNotificationClient)]
    struct OutputWatcher {
        tx: std::sync::mpsc::Sender<()>,
    }

    impl IMMNotificationClient_Impl for OutputWatcher_Impl {
        fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, _id: &PCWSTR) -> HRESULT {
            // Only the console render default drives offload; the other roles
            // fire alongside it on a normal switch and would just double up.
            if flow == eRender && role == eConsole {
                let _ = self.tx.send(());
            }
            S_OK
        }
        fn OnDeviceStateChanged(&self, _: &PCWSTR, _: u32) -> HRESULT {
            S_OK
        }
        fn OnDeviceAdded(&self, _: &PCWSTR) -> HRESULT {
            S_OK
        }
        fn OnDeviceRemoved(&self, _: &PCWSTR) -> HRESULT {
            S_OK
        }
        fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> HRESULT {
            S_OK
        }
    }

    #[cfg(test)]
    mod tests {
        use super::{
            IUnknown, S_OK, default_output, list_devices, out_interface, out_value, set_default,
            watch_default_output,
        };
        use windows_core::HRESULT;

        const E_FAIL: HRESULT = HRESULT(0x8000_4005_u32 as i32);

        // Bugs caught: 0, False positives: 0
        #[test]
        fn a_com_result_is_the_written_value_or_the_calls_error() {
            let write = |p: *mut u32, hr| {
                // SAFETY: `out_value` passes a pointer to a live value.
                unsafe { p.write(7) };
                hr
            };
            assert_eq!(out_value(|p| write(p, S_OK)).unwrap(), 7);
            assert_eq!(out_value(|p| write(p, E_FAIL)).unwrap_err().code(), E_FAIL);
        }

        // Bugs caught: 0, False positives: 0
        #[test]
        fn a_missing_com_interface_is_an_error_even_when_the_call_succeeds() {
            assert!(out_interface::<IUnknown>(|_| S_OK).is_err());
            assert_eq!(
                out_interface::<IUnknown>(|_| E_FAIL).unwrap_err().code(),
                E_FAIL
            );
        }

        /// Live cross-check of the APO endpoint probe: prints whether Equalizer
        /// APO is hooked into each real output. The one test that proves the id
        /// this module hands out lines up with the `MMDevices` registry layout
        /// `apo::device` reads. Compare the output against APO's Configurator.
        /// Run with: `cargo test -- --ignored --nocapture reports_apo_per_output`
        #[test]
        #[ignore]
        fn reports_apo_per_output() {
            use fastpeq_core::apo::device::{EndpointApo, endpoint_state};

            let devices = list_devices().expect("enumeration should succeed");
            for d in &devices {
                println!(
                    "{}{:<40} {:?}",
                    if d.is_default { "* " } else { "  " },
                    d.name,
                    endpoint_state(&d.id)
                );
            }
            // A machine with outputs must resolve every one of them; `Unknown`
            // across the board would mean the id/registry mapping has drifted.
            assert!(
                devices
                    .iter()
                    .any(|d| endpoint_state(&d.id) != EndpointApo::Unknown),
                "no output resolved — the endpoint id → registry mapping is broken"
            );
            let (id, name) = default_output().expect("expected a default output");
            println!("default: {name} [{id}] -> {:?}", endpoint_state(&id));
        }

        /// Smoke test against the real machine; ignored by default because it
        /// needs actual audio hardware. Run with:
        /// `cargo test -- --ignored lists_real_devices`
        #[test]
        #[ignore]
        fn lists_real_devices() {
            let devices = list_devices().expect("enumeration should succeed");
            for d in &devices {
                println!(
                    "{}{}  [{}]",
                    if d.is_default { "* " } else { "  " },
                    d.name,
                    d.id
                );
            }
            assert!(!devices.is_empty(), "expected at least one output device");
        }

        /// Exercises the undocumented `IPolicyConfig::SetDefaultEndpoint` vtable
        /// slot end-to-end by re-setting the default to the device that's *already*
        /// default — no audible change, but proves the COM call dispatches to the
        /// right method. Ignored by default (needs real hardware and mutates the
        /// system default). Run with:
        /// `cargo test -- --ignored sets_default_to_current`
        #[test]
        #[ignore]
        fn sets_default_to_current() {
            let devices = list_devices().expect("enumeration should succeed");
            let current = devices
                .iter()
                .find(|d| d.is_default)
                .expect("expected a current default device");
            set_default(&current.id).expect("re-setting the current default should succeed");
        }

        /// Live probe of the default-output watch: register, re-assert the
        /// current default via IPolicyConfig, and expect the OS notification
        /// (Windows fires OnDefaultDeviceChanged even for a same-device
        /// re-set). Ignored by default (needs real audio hardware and mutates
        /// the policy store). Run with:
        /// `cargo test -p fastpeq -- --ignored default_output_change_notifies --nocapture`
        #[test]
        #[ignore]
        fn default_output_change_notifies() {
            let (tx, rx) = std::sync::mpsc::channel();
            watch_default_output(move || {
                let _ = tx.send(());
            });
            // Give the watcher thread a beat to register the callback.
            std::thread::sleep(std::time::Duration::from_millis(500));

            let current = list_devices()
                .expect("enumeration should succeed")
                .into_iter()
                .find(|d| d.is_default)
                .expect("expected a current default device");
            set_default(&current.id).expect("re-setting the default should succeed");

            let got = rx.recv_timeout(std::time::Duration::from_secs(3));
            println!("watch notification after set_default: {got:?}");
            assert!(
                got.is_ok(),
                "expected OnDefaultDeviceChanged to reach the watcher"
            );
        }
    }
}

#[cfg(windows)]
pub use imp::{
    default_output, default_output_name, list_devices, set_default, watch_default_output,
};

/// Enumerate output devices (non-Windows stub).
#[cfg(not(windows))]
pub fn list_devices() -> Result<Vec<AudioDevice>, String> {
    Ok(Vec::new())
}

/// Set the default output device (non-Windows stub).
#[cfg(not(windows))]
pub fn set_default(_id: &str) -> Result<(), String> {
    Err("Switching audio devices is only supported on Windows".to_string())
}

/// The default output device id and name (non-Windows stub).
#[cfg(not(windows))]
pub fn default_output() -> Option<(String, String)> {
    None
}

/// The default output device name (non-Windows stub).
#[cfg(not(windows))]
pub fn default_output_name() -> Option<String> {
    None
}

/// Watch for default-output changes (non-Windows stub — never fires).
#[cfg(not(windows))]
pub fn watch_default_output(_on_change: impl Fn() + Send + 'static) {}
