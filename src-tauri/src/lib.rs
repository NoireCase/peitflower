mod flower_scan;

use flower_scan::ScanState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(ScanState::default())
        .invoke_handler(tauri::generate_handler![
            flower_scan::flower_scan_start,
            flower_scan::flower_scan_stop
        ])
        .build(tauri::generate_context!())
        .expect("构建花田手记桌面客户端失败")
        .run(|app_handle, event| {
            if matches!(
                event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                flower_scan::stop_on_exit(app_handle);
            }
        });
}
