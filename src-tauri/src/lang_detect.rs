use lingua::{Language, LanguageDetector, LanguageDetectorBuilder};
use once_cell::sync::OnceCell;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    RwLock,
};
use std::time::Duration;

static DETECTOR: OnceCell<LanguageDetector> = OnceCell::new();
// Lingua 的词表由所有检测器共享。卸载不能和同一次检测的多次查表交错。
static MODELS: RwLock<()> = RwLock::new(());
static SHORT_WARMED: AtomicU64 = AtomicU64::new(0);
static GENERATION: AtomicU64 = AtomicU64::new(0);

fn detector() -> &'static LanguageDetector {
    DETECTOR.get_or_init(|| {
        LanguageDetectorBuilder::from_languages(&[
            Language::Chinese,
            Language::Japanese,
            Language::English,
            Language::Korean,
            Language::French,
            Language::German,
            Language::Spanish,
            Language::Russian,
        ])
        .build()
    })
}

fn warmup_text(initial: Option<&str>) -> Option<&str> {
    // 只有用户明确开启启动预热才提前加载短英文模型。手输和截图要等拿到正文。
    match initial.map(str::trim) {
        None => Some("Hello Language"),
        Some("" | "[INPUT_TRANSLATE]" | "[IMAGE_TRANSLATE]") => None,
        Some(text) => Some(text),
    }
}

pub fn window_opened(initial: Option<&str>, local: bool) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    if !local {
        return;
    }
    if let Some(text) = warmup_text(initial) {
        // 只用开头预载可能需要的模型，最终语言仍由前端实际提交的全文决定。
        let sample = text.chars().take(512).collect::<String>();
        tauri::async_runtime::spawn_blocking(move || {
            let _read = MODELS.read().unwrap();
            if generation == GENERATION.load(Ordering::SeqCst) {
                let start = crate::translation::diagnostics_enabled().then(std::time::Instant::now);
                detector().detect_language_of(sample);
                if let Some(start) = start {
                    log::info!(
                        "[diag] window={generation} warmup_us={}",
                        start.elapsed().as_micros()
                    );
                }
            }
        });
    }
}

fn unload_if_closed(generation: u64) {
    let _write = MODELS.write().unwrap();
    if generation == GENERATION.load(Ordering::SeqCst) {
        if let Some(detector) = DETECTOR.get() {
            detector.unload_language_models();
            if crate::translation::diagnostics_enabled() {
                log::info!("[diag] models_released");
            }
        }
    }
}

pub fn window_closed() {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    // 快速关窗再打开时保留模型。延时任务只处理发起它的那一轮关闭。
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        tauri::async_runtime::spawn_blocking(move || unload_if_closed(generation));
    });
}

fn long_english(text: &str, lang: Language) -> bool {
    lang == Language::English
        && text
            .bytes()
            .filter(u8::is_ascii_alphabetic)
            .nth(119)
            .is_some()
}

fn prepare_short_english(generation: u64) {
    if generation == 0 || SHORT_WARMED.fetch_max(generation, Ordering::SeqCst) >= generation {
        return;
    }
    // 给当前翻译留出启动时间。窗口释放后不再为旧任务载入模型。
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(400)).await;
        tauri::async_runtime::spawn_blocking(move || {
            let _read = MODELS.read().unwrap();
            if generation == GENERATION.load(Ordering::SeqCst) {
                detector().detect_language_of("Hello Language");
                if crate::translation::diagnostics_enabled() {
                    log::info!("[diag] short_english_ready");
                }
            }
        });
    });
}

fn detect_lang(text: &str) -> String {
    let _read = MODELS.read().unwrap();
    let generation = GENERATION.load(Ordering::SeqCst);
    let lang = match detector().detect_language_of(text) {
        Some(v) => v,
        None => return "en".to_string(),
    };
    if long_english(text, lang)
        && generation != 0
        && crate::config::get_bool("preload_short_english").unwrap_or(true)
    {
        prepare_short_english(generation);
    }
    let code = match lang {
        Language::Chinese => "zh_cn",
        Language::Japanese => "ja",
        Language::English => "en",
        Language::Korean => "ko",
        Language::French => "fr",
        Language::German => "de",
        Language::Spanish => "es",
        Language::Russian => "ru",
    };
    code.to_string()
}

#[tauri::command]
pub async fn lang_detect(text: String) -> Result<String, ()> {
    // 长文本的检测本身也要时间，放到阻塞线程池，别占 UI 主线程
    match tauri::async_runtime::spawn_blocking(move || detect_lang(&text)).await {
        Ok(v) => Ok(v),
        Err(_) => Err(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prewarm_uses_real_text_and_skips_empty_windows() {
        assert_eq!(warmup_text(None), Some("Hello Language"));
        for input in [" ", "[INPUT_TRANSLATE]", "[IMAGE_TRANSLATE]"] {
            assert_eq!(warmup_text(Some(input)), None);
        }
        assert_eq!(warmup_text(Some(" 中文材料 ")), Some("中文材料"));
    }

    #[test]
    fn short_warmup_only_after_long_english() {
        assert!(!long_english("abc", Language::English));
        assert!(!long_english(&"a ".repeat(119), Language::English));
        assert!(!long_english(&"a".repeat(120), Language::French));
        assert!(long_english(&"a".repeat(120), Language::English));
    }

    #[test]
    fn detector_works_after_unload() {
        let generation = GENERATION.load(Ordering::SeqCst);
        assert_eq!(detect_lang("中文材料"), "zh_cn");
        assert_eq!(detect_lang("This is a short English sentence."), "en");
        unload_if_closed(generation);
        assert_eq!(detect_lang("This is a short English sentence."), "en");
        assert_eq!(detect_lang("これは日本語の文章です"), "ja");
        unload_if_closed(generation);
    }
}
