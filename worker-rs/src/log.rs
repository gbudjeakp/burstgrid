//! `[component] message` lines, the same shape the TypeScript agent prints (logEvent).

#[macro_export]
macro_rules! info {
    ($component:expr, $($arg:tt)*) => { println!("[{}] {}", $component, format!($($arg)*)) };
}

#[macro_export]
macro_rules! warn {
    ($component:expr, $($arg:tt)*) => { eprintln!("[{}] {}", $component, format!($($arg)*)) };
}
