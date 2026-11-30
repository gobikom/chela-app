pub mod auth;
pub mod frame;
pub mod map;
pub mod wire;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn error(message: &str) -> std::io::Error {
    std::io::Error::other(message)
}
