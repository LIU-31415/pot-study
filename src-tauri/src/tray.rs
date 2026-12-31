use crate::clipboard::*;
use crate::config::{get_bool, get_str, set};
use crate::window::config_window;
use crate::window::input_translate;
use crate::window::ocr_recognize;
use crate::window::ocr_translate;
use crate::window::updater_window;
use log::info;
use tauri::{
    menu::{CheckMenuItemBuilder, Menu, MenuBuilder, SubmenuBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};
use tauri_plugin_global_shortcut::GlobalShortcutExt;
use tauri_plugin_opener::OpenerExt;

pub fn init_tray(app: &AppHandle) -> tauri::Result<()> {
    TrayIconBuilder::with_id("pot")
        .icon(tauri::image::Image::new(
            include_bytes!("../icons/tray.rgba"),
            48,
            48,
        ))
        .tooltip(format!("Pot Study {}", app.package_info().version))
        .show_menu_on_left_click(false)
        .menu(&menu(app, "", "")?)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "input_translate" => on_input_translate_click(),
            "copy_source" => on_auto_copy_click(app, "source"),
            "clipboard_monitor" => on_clipboard_monitor_click(app),
            "copy_target" => on_auto_copy_click(app, "target"),
            "copy_source_target" => on_auto_copy_click(app, "source_target"),
            "copy_disable" => on_auto_copy_click(app, "disable"),
            "ocr_recognize" => on_ocr_recognize_click(),
            "ocr_translate" => on_ocr_translate_click(),
            "config" => on_config_click(),
            "check_update" => on_check_update_click(),
            "view_log" => on_view_log_click(app),
            "restart" => on_restart_click(app),
            "quit" => on_quit_click(app),
            _ => {}
        })
        .on_tray_icon_event(|_, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                on_tray_click()
            }
        })
        .build(app)?;
    Ok(())
}

#[tauri::command]
pub fn update_tray(
    app_handle: AppHandle,
    language: String,
    copy_mode: String,
) -> Result<(), String> {
    let tray = app_handle.tray_by_id("pot").ok_or("Missing tray")?;
    let next = menu(&app_handle, &language, &copy_mode).map_err(|e| e.to_string())?;
    tray.set_menu(Some(next)).map_err(|e| e.to_string())
}

fn menu(app: &AppHandle, language: &str, copy_mode: &str) -> tauri::Result<Menu<tauri::Wry>> {
    let lang = get_str("app_language").unwrap_or_else(|| "en".into());
    let mode = get_str("translate_auto_copy").unwrap_or_else(|| "disable".into());
    let t = labels(if language.is_empty() { &lang } else { language });
    let copy = if copy_mode.is_empty() {
        &mode
    } else {
        copy_mode
    };
    let option = |name: &str, title: &str| {
        CheckMenuItemBuilder::with_id(format!("copy_{name}"), title)
            .checked(copy == name)
            .build(app)
    };
    let submenu = SubmenuBuilder::new(app, t.auto_copy)
        .item(&option("source", t.copy_source)?)
        .item(&option("target", t.copy_target)?)
        .item(&option("source_target", t.copy_source_target)?)
        .separator()
        .item(&option("disable", t.copy_disable)?)
        .build()?;
    let monitor = CheckMenuItemBuilder::with_id("clipboard_monitor", t.clipboard_monitor)
        .checked(get_bool("clipboard_monitor").unwrap_or(false))
        .build(app)?;
    MenuBuilder::new(app)
        .text("input_translate", t.input_translate)
        .item(&monitor)
        .item(&submenu)
        .separator()
        .text("ocr_recognize", t.ocr_recognize)
        .text("ocr_translate", t.ocr_translate)
        .separator()
        .text("config", t.config)
        .text("check_update", t.check_update)
        .text("view_log", t.view_log)
        .separator()
        .text("restart", t.restart)
        .text("quit", t.quit)
        .build()
}

fn on_tray_click() {
    let event = match get_str("tray_click_event") {
        Some(v) => v,
        None => {
            set("tray_click_event", "config");
            "config".to_string()
        }
    };
    match event.as_str() {
        "config" => config_window(),
        "translate" => input_translate(),
        "ocr_recognize" => ocr_recognize(),
        "ocr_translate" => ocr_translate(),
        "disable" => {}
        _ => config_window(),
    }
}
fn on_input_translate_click() {
    input_translate();
}
fn on_clipboard_monitor_click(app: &AppHandle) {
    let enable_clipboard_monitor = match get_bool("clipboard_monitor") {
        Some(v) => v,
        None => {
            set("clipboard_monitor", false);
            false
        }
    };
    let current = !enable_clipboard_monitor;
    // Update Config File
    set("clipboard_monitor", current);
    // 必须通知前端：已经打开的翻译窗口靠 useConfig 的事件同步，
    // 收不到就会继续用旧值，结果把译文又写回剪贴板、反过来再触发一次监听
    let _ = app.emit("config-changed", ["clipboard_monitor"]);
    set_clipboard_monitor(app.clone(), current);
    // Update Tray Menu Status
    let _ = update_tray(app.clone(), String::new(), String::new());
}
fn on_auto_copy_click(app: &AppHandle, mode: &str) {
    info!("Set copy mode to: {}", mode);
    set("translate_auto_copy", mode);
    let _ = app.emit("config-changed", ["translate_auto_copy"]);
    let _ = update_tray(app.clone(), "".to_string(), mode.to_string());
}
fn on_ocr_recognize_click() {
    ocr_recognize();
}
fn on_ocr_translate_click() {
    ocr_translate();
}

fn on_config_click() {
    config_window();
}

fn on_check_update_click() {
    updater_window();
}
fn on_view_log_click(app: &AppHandle) {
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = app.opener().open_path(dir.to_string_lossy(), None::<&str>);
    }
}
fn on_restart_click(app: &AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static RESTARTING: AtomicBool = AtomicBool::new(false);
    if RESTARTING.swap(true, Ordering::AcqRel) {
        return;
    }
    info!("============== Restart App ==============");
    if let Err(error) = crate::instance::spawn_replacement() {
        RESTARTING.store(false, Ordering::Release);
        log::error!("Failed to restart Pot Study: {error}");
        use tauri_plugin_notification::NotificationExt;
        let _ = app
            .notification()
            .builder()
            .title("Pot Study")
            .body(format!(
                "{}: {error}",
                labels(&get_str("app_language").unwrap_or_default()).restart
            ))
            .show();
        return;
    }
    let _ = app.global_shortcut().unregister_all();
    app.exit(0);
}
fn on_quit_click(app: &AppHandle) {
    let _ = app.global_shortcut().unregister_all();
    info!("============== Quit App ==============");
    app.exit(0);
}

struct Labels {
    input_translate: &'static str,
    copy_source: &'static str,
    copy_target: &'static str,
    clipboard_monitor: &'static str,
    copy_source_target: &'static str,
    copy_disable: &'static str,
    ocr_recognize: &'static str,
    ocr_translate: &'static str,
    config: &'static str,
    check_update: &'static str,
    view_log: &'static str,
    restart: &'static str,
    quit: &'static str,
    auto_copy: &'static str,
}

fn labels(language: &str) -> Labels {
    match language {
        "uk" => Labels {
            input_translate: "Введення перекладу",
            copy_source: "Джерело",
            copy_target: "Мета",
            clipboard_monitor: "Стежити за буфером обміну",
            copy_source_target: "Джерело+Мета",
            copy_disable: "Відключивши",
            ocr_recognize: "Розпізнавання тексту",
            ocr_translate: "Переклад зображення",
            config: "Настройка",
            check_update: "Перевірити оновлення",
            view_log: "Перегляд журналу",
            restart: "Перезапустити додаток",
            quit: "Вихід",
            auto_copy: "Автоматичне копіювання",
        },
        "pt_br" => Labels {
            input_translate: "Traduzir Entrada",
            copy_source: "Origem",
            copy_target: "Destino",
            clipboard_monitor: "Monitorando a área de transferência",
            copy_source_target: "Origem+Destino",
            copy_disable: "Desabilitar",
            ocr_recognize: "Reconhecimento de Texto",
            ocr_translate: "Tradução de Imagem",
            config: "Configurações",
            check_update: "Checar por Atualização",
            view_log: "Exibir Registro",
            restart: "Reiniciar aplicativo",
            quit: "Sair",
            auto_copy: "Copiar Automaticamente",
        },
        "fa" => Labels {
            input_translate: "متن",
            copy_source: "منبع",
            copy_target: "هدف",
            clipboard_monitor: "گوش دادن به تخته برش",
            copy_source_target: "منبع + هدف",
            copy_disable: "متن",
            ocr_recognize: "تشخیص متن",
            ocr_translate: "ترجمه عکس",
            config: "تنظیمات ترجیح",
            check_update: "بررسی بروزرسانی",
            view_log: "مشاهده گزارشات",
            restart: "راه‌اندازی مجدد برنامه",
            quit: "خروج",
            auto_copy: "کپی خودکار",
        },
        "ru" => Labels {
            input_translate: "Ввод перевода",
            copy_source: "Источник",
            copy_target: "Цель",
            clipboard_monitor: "Следить за буфером обмена",
            copy_source_target: "Источник+Цель",
            copy_disable: "Отключить",
            ocr_recognize: "Распознавание текста",
            ocr_translate: "Перевод изображения",
            config: "Настройки",
            check_update: "Проверить обновления",
            view_log: "Просмотр журнала",
            restart: "Перезапустить приложение",
            quit: "Выход",
            auto_copy: "Автоматическое копирование",
        },
        "de" => Labels {
            input_translate: "Eingabeübersetzung",
            copy_source: "Quelle",
            copy_target: "Ziel",
            clipboard_monitor: "Zwischenablage überwachen",
            copy_source_target: "Quelle+Ziel",
            copy_disable: "Deaktivieren",
            ocr_recognize: "Texterkennung",
            ocr_translate: "Bildübersetzung",
            config: "Einstellungen",
            check_update: "Auf Updates prüfen",
            view_log: "Protokoll anzeigen",
            restart: "Anwendung neu starten",
            quit: "Beenden",
            auto_copy: "Automatisch kopieren",
        },
        "fr" => Labels {
            input_translate: "Traduction d'entrée",
            copy_source: "Source",
            copy_target: "Cible",
            clipboard_monitor: "Surveiller le presse-papiers",
            copy_source_target: "Source+Cible",
            copy_disable: "Désactiver",
            ocr_recognize: "Reconnaissance de texte",
            ocr_translate: "Traduction d'image",
            config: "Paramètres",
            check_update: "Vérifier les mises à jour",
            view_log: "Voir le journal",
            restart: "Redémarrer l'application",
            quit: "Quitter",
            auto_copy: "Copier automatiquement",
        },
        "ko" => Labels {
            input_translate: "입력 번역",
            copy_source: "원문",
            copy_target: "번역문",
            clipboard_monitor: "감청 전단판",
            copy_source_target: "원문+번역문",
            copy_disable: "닫기",
            ocr_recognize: "문자인식",
            ocr_translate: "스크린샷 번역",
            config: "기본 설정",
            check_update: "업데이트 확인",
            view_log: "로그 보기",
            restart: "응용 프로그램 다시 시작",
            quit: "퇴출",
            auto_copy: "자동 복사",
        },
        "ja" => Labels {
            input_translate: "翻訳を入力",
            copy_source: "原文",
            copy_target: "訳文",
            clipboard_monitor: "クリップボードを監視する",
            copy_source_target: "原文+訳文",
            copy_disable: "閉じる",
            ocr_recognize: "テキスト認識",
            ocr_translate: "スクリーンショットの翻訳",
            config: "プリファレンス設定",
            check_update: "更新を確認する",
            view_log: "ログを見る",
            restart: "アプリの再起動",
            quit: "退出する",
            auto_copy: "自動コピー",
        },
        "zh_tw" => Labels {
            input_translate: "輸入翻譯",
            copy_source: "原文",
            copy_target: "譯文",
            clipboard_monitor: "偵聽剪貼簿",
            copy_source_target: "原文+譯文",
            copy_disable: "關閉",
            ocr_recognize: "文字識別",
            ocr_translate: "截圖翻譯",
            config: "偏好設定",
            check_update: "檢查更新",
            view_log: "查看日誌",
            restart: "重啓程式",
            quit: "退出",
            auto_copy: "自動複製",
        },
        "zh_cn" => Labels {
            input_translate: "输入翻译",
            copy_source: "原文",
            copy_target: "译文",
            clipboard_monitor: "监听剪切板",
            copy_source_target: "原文+译文",
            copy_disable: "关闭",
            ocr_recognize: "文字识别",
            ocr_translate: "截图翻译",
            config: "偏好设置",
            check_update: "检查更新",
            view_log: "查看日志",
            restart: "重启应用",
            quit: "退出",
            auto_copy: "自动复制",
        },
        _ => Labels {
            input_translate: "Input Translate",
            copy_source: "Source",
            copy_target: "Target",
            clipboard_monitor: "Clipboard Monitor",
            copy_source_target: "Source+Target",
            copy_disable: "Disable",
            ocr_recognize: "OCR Recognize",
            ocr_translate: "OCR Translate",
            config: "Config",
            check_update: "Check Update",
            view_log: "View Log",
            restart: "Restart",
            quit: "Quit",
            auto_copy: "Auto Copy",
        },
    }
}
