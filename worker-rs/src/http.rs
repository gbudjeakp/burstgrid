//! Small HTTP server plumbing shared by the health, cache and credentials servers.

use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use std::future::Future;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

pub type Body = BoxBody<Bytes, std::io::Error>;

pub fn full(status: StatusCode, body: impl Into<Bytes>) -> Response<Body> {
    let mut r = Response::new(Full::new(body.into()).map_err(|never: Infallible| match never {}).boxed());
    *r.status_mut() = status;
    r
}

pub fn json(status: StatusCode, value: &serde_json::Value) -> Response<Body> {
    let mut r = full(status, value.to_string());
    r.headers_mut().insert("content-type", "application/json".parse().unwrap());
    r
}

pub fn empty(status: StatusCode) -> Response<Body> {
    full(status, Bytes::new())
}

/// Serves `handler` on `listener` until `stop` is cancelled.
pub fn serve<H, F>(listener: TcpListener, stop: CancellationToken, handler: H)
where
    H: Fn(Request<Incoming>, SocketAddr) -> F + Send + Sync + 'static,
    F: Future<Output = Response<Body>> + Send + 'static,
{
    let handler = Arc::new(handler);
    tokio::spawn(async move {
        loop {
            let (stream, peer) = tokio::select! {
                _ = stop.cancelled() => return,
                r = listener.accept() => match r { Ok(v) => v, Err(_) => continue },
            };
            let handler = handler.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req| {
                    let handler = handler.clone();
                    async move { Ok::<_, Infallible>(handler(req, peer).await) }
                });
                let _ = http1::Builder::new().serve_connection(TokioIo::new(stream), svc).await;
            });
        }
    });
}

/// /health/live and /health/ready (src/worker/health.ts).
pub async fn health_server(addr: SocketAddr, stop: CancellationToken, ready: Arc<dyn Fn() -> bool + Send + Sync>) -> std::io::Result<()> {
    let listener = TcpListener::bind(addr).await?;
    serve(listener, stop, move |req, _| {
        let ready = ready.clone();
        async move {
            match req.uri().path() {
                "/health/live" => json(StatusCode::OK, &serde_json::json!({ "ok": true })),
                "/health/ready" => {
                    let r = ready();
                    json(if r { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE }, &serde_json::json!({ "ready": r }))
                }
                _ => empty(StatusCode::NOT_FOUND),
            }
        }
    });
    Ok(())
}
