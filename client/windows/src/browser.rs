use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    ffi::c_void,
    ptr::null_mut,
    rc::Rc,
    sync::{mpsc, OnceLock},
};

use serde::Deserialize;
use url::Url;
use webview2_com::{
    take_pwstr, AddScriptToExecuteOnDocumentCreatedCompletedHandler,
    CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
    DownloadStartingEventHandler, LaunchingExternalUriSchemeEventHandler,
    Microsoft::Web::WebView2::Win32::*, MoveFocusRequestedEventHandler,
    NavigationCompletedEventHandler, NavigationStartingEventHandler,
    NewWindowRequestedEventHandler, PermissionRequestedEventHandler, ProcessFailedEventHandler,
    ServerCertificateErrorDetectedEventHandler, WebMessageReceivedEventHandler,
    WebResourceRequestedEventHandler,
};
use windows::{
    core::{s, w, Error, Interface, Result as WinResult, BOOL, HRESULT, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::{FreeLibrary, HWND, LPARAM, RECT, WPARAM},
        System::LibraryLoader::{
            GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        },
        UI::WindowsAndMessaging::{GetForegroundWindow, PostMessageW, WM_APP, WM_CLOSE},
    },
};

use crate::Options;

const PREVIEW_HOST: PCWSTR = w!("preview.example");
const PREVIEW_URL: &str = "https://preview.example/preview/index.html";
const MAX_MESSAGE: usize = (8 * 1024 * 1024usize).div_ceil(3) * 4 + 4096;

type CreateEnvironment =
    unsafe extern "system" fn(PCWSTR, PCWSTR, *mut c_void, *mut c_void) -> HRESULT;
static CREATE_ENVIRONMENT: OnceLock<CreateEnvironment> = OnceLock::new();

fn loader() -> Result<CreateEnvironment, String> {
    if let Some(create) = CREATE_ENVIRONMENT.get() {
        return Ok(*create);
    }
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let path = exe
        .with_file_name("runtimes")
        .join("win-x64/native/WebView2Loader.dll");
    let module = unsafe {
        LoadLibraryExW(
            &HSTRING::from(path.as_os_str()),
            None,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    }
    .map_err(|error| error.to_string())?;
    let Some(address) =
        (unsafe { GetProcAddress(module, s!("CreateCoreWebView2EnvironmentWithOptions")) })
    else {
        let error = Error::from_thread();
        let _ = unsafe { FreeLibrary(module) };
        return Err(error.to_string());
    };

    // The loader must remain mapped until the process exits, including while COM callbacks run.
    let create = unsafe { std::mem::transmute::<_, CreateEnvironment>(address) };
    Ok(*CREATE_ENVIRONMENT.get_or_init(|| create))
}

fn allows(origin: &Url, address: &str) -> bool {
    let Some((scheme, rest)) = address.split_once("://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if !scheme.eq_ignore_ascii_case("https")
        || authority.is_empty()
        || authority.contains('@')
        || address.contains('\\')
        || address.bytes().any(|byte| byte.is_ascii_control())
    {
        return false;
    }
    Url::parse(address).is_ok_and(|uri| uri.origin() == origin.origin())
}

fn string(get: impl FnOnce(*mut PWSTR) -> WinResult<()>) -> WinResult<String> {
    let mut raw = PWSTR::null();
    let result = get(&mut raw);
    let value = take_pwstr(raw);
    result.map(|()| value)
}

pub struct Browser {
    session: Rc<Session>,
}

struct Session {
    hwnd: HWND,
    options: Options,
    origin: Url,
    controller: RefCell<Option<ICoreWebView2Controller>>,
    generation: Cell<u64>,
    navigation_id: Cell<Option<u64>>,
    initializing: Cell<bool>,
    ready_sent: Cell<bool>,
    loaded: Cell<bool>,
    bounds: Cell<RECT>,
    visible: Cell<bool>,
    interactive: Cell<bool>,
    update_queued: Cell<bool>,
    pending_update: RefCell<Option<PendingUpdate>>,
}

struct PendingUpdate {
    generation: u64,
    navigation_id: Option<u64>,
    reply: mpsc::Receiver<(String, bool)>,
}

#[derive(Deserialize)]
struct UpdateRequest<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(borrow)]
    id: Cow<'a, str>,
    action: &'a str,
}

#[derive(Deserialize)]
struct FrameRequest {
    color: String,
    width: i32,
}

impl Browser {
    pub fn new(hwnd: *mut c_void, options: &Options) -> Result<Self, String> {
        let start = if options.preview.is_some() {
            PREVIEW_URL
        } else {
            &options.origin
        };
        let origin = Url::parse(start).map_err(|error| error.to_string())?;
        if !allows(&origin, start) {
            return Err("Invalid calendar origin".into());
        }
        let session = Rc::new(Session {
            hwnd: HWND(hwnd),
            options: options.clone(),
            origin,
            controller: RefCell::new(None),
            generation: Cell::new(0),
            navigation_id: Cell::new(None),
            initializing: Cell::new(false),
            ready_sent: Cell::new(false),
            loaded: Cell::new(false),
            bounds: Cell::new(RECT::default()),
            visible: Cell::new(false),
            interactive: Cell::new(false),
            update_queued: Cell::new(false),
            pending_update: RefCell::new(None),
        });
        session.begin();
        Ok(Self { session })
    }

    pub fn bounds(&self, x: i32, y: i32, width: i32, height: i32) {
        let bounds = RECT {
            left: x,
            top: y,
            right: x.saturating_add(width.max(0)),
            bottom: y.saturating_add(height.max(0)),
        };
        self.session.bounds.set(bounds);
        if let Some(controller) = self.session.controller() {
            unsafe {
                let _ = controller.SetBounds(bounds);
                let _ = controller.NotifyParentWindowPositionChanged();
            }
        }
    }

    pub fn visibility(&self, visible: bool, interactive: bool) {
        self.session.visible.set(visible);
        self.session.interactive.set(interactive);
        if let Some(controller) = self.session.controller() {
            self.session.update_usage(&controller);
        }
    }

    pub fn focus(&self) {
        self.move_focus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
    }

    pub fn focus_tab(&self, backwards: bool) {
        let reason = if backwards {
            COREWEBVIEW2_MOVE_FOCUS_REASON_PREVIOUS
        } else {
            COREWEBVIEW2_MOVE_FOCUS_REASON_NEXT
        };
        self.move_focus(reason);
    }

    fn move_focus(&self, reason: COREWEBVIEW2_MOVE_FOCUS_REASON) {
        if self.session.visible.get() && unsafe { GetForegroundWindow() } == self.session.hwnd {
            if let Some(controller) = self.session.controller() {
                let _ = unsafe { controller.MoveFocus(reason) };
            }
        }
    }

    pub fn retry(&self) {
        self.session.begin();
    }

    pub fn finish_update(&self) {
        self.session.finish_update();
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        self.session
            .generation
            .set(self.session.generation.get() + 1);
        self.session.close_controller();
    }
}

impl Session {
    fn controller(&self) -> Option<ICoreWebView2Controller> {
        self.controller.borrow().clone()
    }

    fn close_controller(&self) {
        let controller = self.controller.borrow_mut().take();
        if let Some(controller) = controller {
            let _ = unsafe { controller.Close() };
        }
    }

    fn begin(self: &Rc<Self>) {
        if self.initializing.replace(true) {
            return;
        }
        let generation = self.generation.get() + 1;
        self.generation.set(generation);
        self.navigation_id.set(None);
        self.loaded.set(false);
        self.close_controller();

        if self
            .options
            .preview
            .as_ref()
            .is_some_and(|folder| !folder.join("preview/index.html").is_file())
        {
            self.fail(true);
            return;
        }
        if self.create_environment(generation).is_err() {
            self.fail(true);
        }
    }

    fn create_environment(self: &Rc<Self>, generation: u64) -> Result<(), String> {
        let create = loader()?;
        let session = Rc::downgrade(self);
        let completed = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(
            move |result, environment| {
                if let Some(session) = session
                    .upgrade()
                    .filter(|s| s.generation.get() == generation)
                {
                    let started = result.is_ok()
                        && environment.is_some_and(|environment| {
                            session.create_controller(&environment, generation).is_ok()
                        });
                    if !started {
                        session.fail(true);
                    }
                }
                Ok(())
            },
        ));
        let profile = HSTRING::from(self.options.profile.as_os_str());
        unsafe {
            create(
                PCWSTR::null(),
                PCWSTR(profile.as_ptr()),
                null_mut(),
                completed.as_raw(),
            )
        }
        .ok()
        .map_err(|error| error.to_string())
    }

    fn create_controller(
        self: &Rc<Self>,
        environment: &ICoreWebView2Environment,
        generation: u64,
    ) -> WinResult<()> {
        let session = Rc::downgrade(self);
        let env = environment.clone();
        let completed = CreateCoreWebView2ControllerCompletedHandler::create(Box::new(
            move |result, controller| {
                let current = session
                    .upgrade()
                    .filter(|s| s.generation.get() == generation);
                match (current, controller) {
                    (Some(session), Some(controller)) => {
                        *session.controller.borrow_mut() = Some(controller.clone());
                        if result.is_err()
                            || session.configure(&env, &controller, generation).is_err()
                        {
                            session.fail(true);
                        }
                    }
                    (Some(session), None) => session.fail(true),
                    (None, Some(controller)) => {
                        let _ = unsafe { controller.Close() };
                    }
                    (None, None) => {}
                }
                Ok(())
            },
        ));
        unsafe { environment.CreateCoreWebView2Controller(self.hwnd, &completed) }
    }

    fn fail(&self, initializing: bool) {
        if initializing {
            self.initializing.set(false);
        }
        self.loaded.set(false);
        post(self.hwnd, WM_APP + 11, usize::from(initializing));
    }

    fn update_usage(&self, controller: &ICoreWebView2Controller) {
        let visible = self.visible.get();
        let level = if visible && self.interactive.get() {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
        } else {
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
        };
        unsafe {
            let _ = controller.SetIsVisible(visible);
            if let Ok(core) = controller
                .CoreWebView2()
                .and_then(|core| core.cast::<ICoreWebView2_19>())
            {
                let mut current = COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL::default();
                if core.MemoryUsageTargetLevel(&mut current).is_err() || current != level {
                    let _ = core.SetMemoryUsageTargetLevel(level);
                }
            }
        }
    }

    fn configure(
        self: &Rc<Self>,
        environment: &ICoreWebView2Environment,
        controller: &ICoreWebView2Controller,
        generation: u64,
    ) -> WinResult<()> {
        let bridge = self.options.preview.is_none() && self.options.key.is_some();
        let core = unsafe {
            controller.SetIsVisible(false)?;
            controller.SetBounds(self.bounds.get())?;
            controller
                .cast::<ICoreWebView2Controller4>()?
                .SetAllowExternalDrop(false)?;
            let core = controller.CoreWebView2()?;
            let settings = core.Settings()?;
            settings.SetAreHostObjectsAllowed(false)?;
            settings.SetIsWebMessageEnabled(bridge)?;
            settings.SetAreDevToolsEnabled(false)?;
            settings.SetAreDefaultContextMenusEnabled(false)?;
            settings.SetIsStatusBarEnabled(false)?;
            settings
                .cast::<ICoreWebView2Settings3>()?
                .SetAreBrowserAcceleratorKeysEnabled(false)?;
            core
        };

        self.configure_policy(&core, environment, generation)?;
        self.configure_window(controller, &core, generation)?;
        self.update_usage(controller);

        if bridge {
            self.configure_bridge(&core, generation)
        } else {
            self.navigate(&core)
        }
    }

    fn configure_policy(
        self: &Rc<Self>,
        core: &ICoreWebView2,
        environment: &ICoreWebView2Environment,
        generation: u64,
    ) -> WinResult<()> {
        let preview = self.options.preview.as_deref();
        let mut token = 0;
        let origin = self.origin.clone();
        let session = Rc::downgrade(self);
        let navigation = NavigationStartingEventHandler::create(Box::new(move |_, args| {
            if let (Some(session), Some(args)) = (session.upgrade(), args) {
                let allowed = string(|value| unsafe { args.Uri(value) })
                    .is_ok_and(|uri| allows(&session.origin, &uri));
                unsafe { args.SetCancel(!allowed)? };
                if session.generation.get() == generation {
                    if allowed {
                        let mut id = 0;
                        unsafe { args.NavigationId(&mut id)? };
                        session.loaded.set(false);
                        session.navigation_id.set(Some(id));
                    } else if !session.loaded.get() {
                        session.fail(false);
                    }
                }
            }
            Ok(())
        }));
        let frame = NavigationStartingEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let allowed = string(|value| unsafe { args.Uri(value) })
                    .is_ok_and(|uri| allows(&origin, &uri));
                unsafe { args.SetCancel(!allowed)? };
            }
            Ok(())
        }));
        let session = Rc::downgrade(self);
        let popup = NewWindowRequestedEventHandler::create(Box::new(move |core, args| {
            if let Some(args) = args {
                unsafe { args.SetHandled(true)? };
                if let (Some(session), Some(core)) = (session.upgrade(), core) {
                    if session.generation.get() == generation
                        && session.options.key.is_some()
                        && session.options.preview.is_none()
                        && session.loaded.get()
                        && !session.update_queued.get()
                        && session.allows_source(&core)
                    {
                        let uri = string(|value| unsafe { args.Uri(value) })?;
                        if let Some(id) =
                            crate::calendar_task::request_id(&session.options.origin, &uri)
                        {
                            let mut gesture = BOOL::default();
                            unsafe { args.IsUserInitiated(&mut gesture)? };
                            if gesture.as_bool()
                                && session.visible.get()
                                && session.interactive.get()
                            {
                                let request_id = id.to_owned();
                                let options = session.options.clone();
                                session.run_worker(
                                    &core,
                                    id,
                                    crate::calendar_task::failure(id, "failed"),
                                    move || {
                                        (
                                            crate::calendar_task::read_year(&options, &request_id),
                                            false,
                                        )
                                    },
                                );
                            } else {
                                session.reply(
                                    Some(&core),
                                    &crate::calendar_task::failure(id, "cancelled"),
                                    false,
                                );
                            }
                        }
                    }
                }
            }
            Ok(())
        }));
        let external = LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                unsafe { args.SetCancel(true)? };
            }
            Ok(())
        }));
        let certificate =
            ServerCertificateErrorDetectedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    unsafe { args.SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_CANCEL)? };
                }
                Ok(())
            }));
        let download = DownloadStartingEventHandler::create(Box::new(|_, args| {
            if let Some(args) = args {
                unsafe {
                    args.SetCancel(true)?;
                    args.SetHandled(true)?;
                };
            }
            Ok(())
        }));
        let origin = self.origin.clone();
        let notifications = preview.is_none();
        let permission = PermissionRequestedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                if !(notifications
                    && unsafe { args.PermissionKind(&mut kind) }.is_ok()
                    && kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS
                    && string(|value| unsafe { args.Uri(value) })
                        .is_ok_and(|uri| allows(&origin, &uri)))
                {
                    unsafe {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                        args.cast::<ICoreWebView2PermissionRequestedEventArgs3>()?
                            .SetSavesInProfile(false)?;
                    }
                }
            }
            Ok(())
        }));

        let origin = self.origin.clone();
        let forbidden =
            unsafe { environment.CreateWebResourceResponse(None, 403, w!("Forbidden"), w!(""))? };
        let resource = WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let uri = unsafe { args.Request() }
                    .and_then(|request| string(|value| unsafe { request.Uri(value) }));
                if !uri.is_ok_and(|uri| allows(&origin, &uri)) {
                    unsafe { args.SetResponse(&forbidden)? };
                }
            }
            Ok(())
        }));

        unsafe {
            let latest = core.cast::<ICoreWebView2_22>()?;
            core.add_NavigationStarting(&navigation, &mut token)?;
            core.add_FrameNavigationStarting(&frame, &mut token)?;
            core.add_NewWindowRequested(&popup, &mut token)?;
            latest.add_LaunchingExternalUriScheme(&external, &mut token)?;
            latest.add_ServerCertificateErrorDetected(&certificate, &mut token)?;
            latest.add_DownloadStarting(&download, &mut token)?;
            core.add_PermissionRequested(&permission, &mut token)?;
            core.add_WebResourceRequested(&resource, &mut token)?;
            latest.AddWebResourceRequestedFilterWithRequestSourceKinds(
                w!("*"),
                COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
            )?;
            if let Some(folder) = preview {
                latest.SetVirtualHostNameToFolderMapping(
                    PREVIEW_HOST,
                    &HSTRING::from(folder.as_os_str()),
                    COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY,
                )?;
            }
        }
        Ok(())
    }

    fn configure_window(
        self: &Rc<Self>,
        controller: &ICoreWebView2Controller,
        core: &ICoreWebView2,
        generation: u64,
    ) -> WinResult<()> {
        let mut token = 0;
        let session = Rc::downgrade(self);
        let completed = NavigationCompletedEventHandler::create(Box::new(move |core, args| {
            let (Some(session), Some(core), Some(args)) = (session.upgrade(), core, args) else {
                return Ok(());
            };
            if session.generation.get() != generation {
                return Ok(());
            }
            session.navigation_completed(&core, &args)
        }));
        let session = Rc::downgrade(self);
        let process = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            if let (Some(session), Some(args)) = (session.upgrade(), args) {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                unsafe { args.ProcessFailedKind(&mut kind)? };
                if session.generation.get() == generation
                    && matches!(
                        kind,
                        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                            | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                            | COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
                    )
                {
                    session.initializing.set(false);
                    session.fail(false);
                }
            }
            Ok(())
        }));
        let session = Rc::downgrade(self);
        let focus = MoveFocusRequestedEventHandler::create(Box::new(move |_, args| {
            if let (Some(session), Some(args)) = (session.upgrade(), args) {
                let mut reason = COREWEBVIEW2_MOVE_FOCUS_REASON::default();
                unsafe { args.Reason(&mut reason)? };
                if session.generation.get() == generation
                    && matches!(
                        reason,
                        COREWEBVIEW2_MOVE_FOCUS_REASON_NEXT
                            | COREWEBVIEW2_MOVE_FOCUS_REASON_PREVIOUS
                    )
                {
                    unsafe { args.SetHandled(true)? };
                    post(
                        session.hwnd,
                        WM_APP + 13,
                        usize::from(reason == COREWEBVIEW2_MOVE_FOCUS_REASON_PREVIOUS),
                    );
                }
            }
            Ok(())
        }));
        unsafe {
            core.add_NavigationCompleted(&completed, &mut token)?;
            core.add_ProcessFailed(&process, &mut token)?;
            controller.add_MoveFocusRequested(&focus, &mut token)?;
        }
        Ok(())
    }

    fn navigate(&self, core: &ICoreWebView2) -> WinResult<()> {
        unsafe { core.Navigate(&HSTRING::from(self.origin.as_str()))? };
        self.initializing.set(false);
        Ok(())
    }

    fn navigation_completed(
        &self,
        core: &ICoreWebView2,
        args: &ICoreWebView2NavigationCompletedEventArgs,
    ) -> WinResult<()> {
        let mut id = 0;
        let mut success = BOOL::default();
        let mut status = 0;
        let mut error = COREWEBVIEW2_WEB_ERROR_STATUS::default();
        unsafe {
            args.NavigationId(&mut id)?;
            if self.navigation_id.get() != Some(id) {
                return Ok(());
            }
            args.IsSuccess(&mut success)?;
            args.cast::<ICoreWebView2NavigationCompletedEventArgs2>()?
                .HttpStatusCode(&mut status)?;
            args.WebErrorStatus(&mut error)?;
        }
        if success.as_bool() && (200..400).contains(&status) && self.allows_source(core) {
            self.loaded.set(true);
            if !self.ready_sent.replace(true) {
                crate::signal_ready(&self.options);
            }
            post(self.hwnd, WM_APP + 10, 0);
        } else if error != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED {
            self.fail(false);
        }
        Ok(())
    }

    fn allows_source(&self, core: &ICoreWebView2) -> bool {
        string(|value| unsafe { core.Source(value) }).is_ok_and(|uri| allows(&self.origin, &uri))
    }

    fn configure_bridge(self: &Rc<Self>, core: &ICoreWebView2, generation: u64) -> WinResult<()> {
        let session = Rc::downgrade(self);
        let message = WebMessageReceivedEventHandler::create(Box::new(move |core, args| {
            if let (Some(session), Some(core), Some(args)) = (session.upgrade(), core, args) {
                if session.generation.get() == generation
                    && !session.update_queued.get()
                    && session.allows_source(&core)
                    && string(|value| unsafe { args.Source(value) })
                        .is_ok_and(|uri| allows(&session.origin, &uri))
                {
                    let request = string(|value| unsafe { args.WebMessageAsJson(value) })?;
                    session.receive_update(&core, request);
                }
            }
            Ok(())
        }));
        let mut token = 0;
        unsafe { core.add_WebMessageReceived(&message, &mut token)? };

        let origin = serde_json::to_string(&self.origin.origin().ascii_serialization())
            .expect("URL origin serializes to JSON");
        let version = env!("CARGO_PKG_VERSION");
        let script = HSTRING::from(format!(
            "if (self === top && location.origin === {origin}) Object.defineProperty(window, 'calendarDesktopVersion', {{value: '{version}'}});"
        ));
        let session = Rc::downgrade(self);
        let completed_core = core.clone();
        let completed = AddScriptToExecuteOnDocumentCreatedCompletedHandler::create(Box::new(
            move |result, _| {
                if let Some(session) = session
                    .upgrade()
                    .filter(|s| s.generation.get() == generation)
                {
                    if result.is_err() || session.navigate(&completed_core).is_err() {
                        session.fail(true);
                    }
                }
                Ok(())
            },
        ));
        unsafe { core.AddScriptToExecuteOnDocumentCreated(&script, &completed) }
    }

    fn receive_update(&self, core: &ICoreWebView2, request: String) {
        if request.len() > MAX_MESSAGE {
            return;
        }
        let Ok(meta) = serde_json::from_str::<UpdateRequest>(&request) else {
            return;
        };
        if meta.kind != "calendar-desktop"
            || meta.id.is_empty()
            || meta.id.encode_utf16().count() > 128
        {
            return;
        }

        if matches!(meta.action, "frame-get" | "frame-set") {
            let input = if meta.action == "frame-get" {
                Some(None)
            } else if request.len() <= 1024 && self.pending_update.borrow().is_none() {
                serde_json::from_str::<FrameRequest>(&request)
                    .ok()
                    .and_then(|input| crate::shell::Frame::from_input(&input.color, input.width))
                    .map(Some)
            } else {
                None
            };
            let state = input.and_then(|update| crate::shell::frame_settings(self.hwnd.0, update));
            let reply = if let Some((frame, high_contrast)) = state {
                serde_json::json!({
                    "type": meta.kind, "id": meta.id, "ok": true,
                    "color": frame.color(), "width": frame.width, "highContrast": high_contrast,
                })
            } else {
                serde_json::json!({"type": meta.kind, "id": meta.id, "ok": false})
            };
            self.reply(Some(core), &reply.to_string(), false);
        } else if meta.action == "calendar-export" {
            let ok = crate::export::open();
            let reply = serde_json::json!({"id": meta.id, "ok": ok});
            self.reply(Some(core), &reply.to_string(), false);
        } else if meta.action != "check" && self.pending_update.borrow().is_some() {
            self.reply(Some(core), &failed_reply(&meta.id), false);
        } else if meta.action == "stage" {
            let options = self.options.clone();
            let id = meta.id.into_owned();
            self.run_worker(core, &id, failed_reply(&id), move || {
                crate::updates::handle(&options, &request)
            });
        } else {
            let (reply, close) = crate::updates::handle(&self.options, &request);
            self.reply(Some(core), &reply, close);
        }
    }

    fn run_worker(
        &self,
        core: &ICoreWebView2,
        id: &str,
        failure: String,
        job: impl FnOnce() -> (String, bool) + Send + 'static,
    ) {
        if self.pending_update.borrow().is_some() {
            self.reply(
                Some(core),
                &crate::calendar_task::failure(id, "busy"),
                false,
            );
            return;
        }
        let hwnd = self.hwnd.0 as usize;
        let (send, reply) = mpsc::channel();
        let worker = std::thread::Builder::new().spawn(move || {
            if send.send(job()).is_ok() {
                post(HWND(hwnd as *mut c_void), WM_APP + 14, 0);
            }
        });
        if worker.is_ok() {
            *self.pending_update.borrow_mut() = Some(PendingUpdate {
                generation: self.generation.get(),
                navigation_id: self.navigation_id.get(),
                reply,
            });
        } else {
            self.reply(Some(core), &failure, false);
        }
    }

    fn finish_update(&self) {
        let mut pending = self.pending_update.borrow_mut();
        let Some(update) = pending.as_ref() else {
            return;
        };
        let same_document = update.generation == self.generation.get()
            && update.navigation_id == self.navigation_id.get();
        let (reply, close) = match update.reply.try_recv() {
            Ok(result) => result,
            Err(mpsc::TryRecvError::Disconnected) => {
                *pending = None;
                return;
            }
            Err(mpsc::TryRecvError::Empty) => return,
        };
        *pending = None;
        drop(pending);

        let core = if same_document {
            self.controller()
                .and_then(|controller| unsafe { controller.CoreWebView2().ok() })
        } else {
            None
        };
        self.reply(core.as_ref(), &reply, close);
    }

    fn reply(&self, core: Option<&ICoreWebView2>, reply: &str, close: bool) {
        if let Some(core) = core.filter(|core| self.allows_source(core)) {
            if !reply.is_empty() {
                let _ = unsafe { core.PostWebMessageAsJson(&HSTRING::from(reply)) };
            }
        }
        if close {
            self.update_queued.set(true);
            post(self.hwnd, WM_CLOSE, 0);
        }
    }
}

fn post(hwnd: HWND, message: u32, parameter: usize) {
    let _ = unsafe { PostMessageW(Some(hwnd), message, WPARAM(parameter), LPARAM(0)) };
}

fn failed_reply(id: &str) -> String {
    serde_json::json!({
        "type": "calendar-desktop",
        "id": id,
        "ok": false,
        "version": null,
        "blocked": false,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn permits_only_the_configured_https_origin() {
        let origin = Url::parse("https://calendar.example").unwrap();
        for address in [
            "https://calendar.example/events",
            "https://CALENDAR.EXAMPLE:443/month?date=2026-12#today",
        ] {
            assert!(allows(&origin, address), "{address}");
        }
        for address in [
            "http://calendar.example",
            "https://calendar.example:444",
            "https://calendar.example.evil.test",
            "https://calendar.example@evil.test",
            "https://@calendar.example",
            "https:///calendar.example",
            "https://u:p@calendar.example",
            "https://calendar.example\\events",
            "https://calendar.example\n",
            "javascript:alert(1)",
            "blob:https://calendar.example/test",
            "https://preview.example/preview/index.html",
        ] {
            assert!(!allows(&origin, address), "{address}");
        }
    }

    #[test]
    fn custom_port_and_preview_each_use_their_own_origin() {
        let custom = Url::parse("https://calendar.example:8443").unwrap();
        assert!(allows(&custom, "https://calendar.example:8443/calendar"));
        assert!(!allows(&custom, "https://calendar.example/calendar"));
        let preview = Url::parse(PREVIEW_URL).unwrap();
        assert!(allows(&preview, "https://preview.example/js/calendar.mjs"));
        assert!(!allows(&preview, custom.as_str()));
    }
}
