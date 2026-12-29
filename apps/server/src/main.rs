mod access_control;
mod account_browser_profile;
mod account_login;
mod account_login_check;
mod account_login_credentials;
mod account_status_refresh;
mod admin_access;
mod admin_auth;
mod admin_password;
mod admin_routes;
mod admin_users;
mod admin_users_store;
#[cfg(test)]
mod admin_users_tests;
mod audio_api;
mod audio_transcode;
mod browser_session_events;
mod browser_session_list;
mod browser_session_public;
mod browser_session_setup;
mod browser_session_stream;
mod browser_sessions;
mod callback_host;
mod console_routes;
mod conversation_affinity;
mod conversation_replay;
mod external_cdp;
mod failure_strategy;
mod file_api;
mod flow_browser_lifecycle;
mod flow_browser_open;
mod flow_runner;
mod flow_runtime;
mod flow_templates;
mod generation_queue;
mod image_api;
mod image_api_response;
mod image_assets;
mod image_file_refs;
mod image_flow_execution;
mod image_multipart;
mod image_output;
mod image_parameters;
mod image_request;
mod image_stream;
mod image_task_completion;
mod image_task_queue;
mod js_flow_runner;
mod media_execution;
mod media_input;
mod media_multipart;
mod media_transcode;
mod model_api;
mod net_client;
mod oauth_login;
mod pagination;
#[cfg(test)]
mod plugin_live_tests;
mod plugin_locks;
mod plugin_login_prepare;
mod plugin_process;
mod plugin_runtime_acquire;
mod plugin_runtime_control;
#[cfg(test)]
mod plugin_runtime_control_tests;
mod plugin_scripts;
mod port_process;
mod protocol_api;
mod protocol_attachments;
mod protocol_error;
mod protocol_files;
mod protocol_output;
mod protocol_queue;
mod protocol_request;
mod protocol_storage;
mod protocol_stream;
mod protocol_task;
mod protocol_websocket;
mod realtime_api;
mod realtime_primary;
mod realtime_transport;
mod request_identity;
mod request_receipts;
mod routes;
mod server_plugin_host;
mod settings;
mod sse_decoder;
mod store;
mod store_accounts;
mod store_entities;
mod store_generation_queue;
mod store_helpers;
mod store_models;
mod store_persistence;
mod store_weixin;
mod store_weixin_query;
mod system_control;
mod upload_cleanup;
mod value_utils;
mod video_api;
mod video_api_response;
mod video_creation;
mod video_file_refs;
mod video_flow_execution;
mod video_multipart;
mod video_request;
mod weixin;

#[cfg(test)]
mod browser_session_route_tests;
#[cfg(test)]
mod image_api_tests;
#[cfg(test)]
mod pagination_route_tests;
#[cfg(test)]
mod routes_login_tests;
#[cfg(test)]
mod routes_tests;
#[cfg(test)]
mod store_dispatch_tests;
mod store_quota;
#[cfg(test)]
mod store_quota_tests;
mod store_tasks;
#[cfg(test)]
mod store_tests;
#[cfg(test)]
mod test_fixtures;
#[cfg(test)]
mod video_api_tests;

use std::path::PathBuf;
use std::sync::Arc;

use actix_files::Files;
use actix_web::{dev::Service, web, App, HttpServer};
use futures_util::future::{ready, Either, FutureExt};
use generation_queue::CredentialCipher;
use image_task_queue::ImageTaskQueue;
use mediagen_browser_gateway::{BrowserGateway, BrowserGatewayConfig};
use mediagen_plugin_runtime::PluginLoader;
use oauth_login::OAuthLoginStore;
use store::AppStore;
use tokio::sync::Notify;

use routes::{
    account, account_summary, accounts, cancel_task, check_accounts_login, delete_account, health,
    plugins, settings, setup, tasks, toggle_account, update_account, update_settings,
};

#[derive(Clone)]
pub struct ServerState {
    pub(crate) api_bind: (String, u16),
    pub(crate) admin: Arc<admin_users_store::AdminStore>,
    pub plugin_loader: Arc<PluginLoader>,
    pub browser_gateway: Arc<BrowserGateway>,
    pub store: Arc<AppStore>,
    pub oauth_logins: OAuthLoginStore,
    pub file_root: PathBuf,
    pub(crate) model_catalog: model_api::Catalog,
    pub(crate) realtime: realtime_api::Sessions,
    pub image_task_queue: Arc<ImageTaskQueue>,
    pub video_task_queue: Arc<ImageTaskQueue>,
    pub(crate) credential_cipher: Arc<CredentialCipher>,
    pub(crate) generation_queue_enabled: bool,
    pub(crate) generation_queue_notify: Arc<Notify>,
    pub(crate) account_refresh: Arc<account_status_refresh::AccountRefreshRuntime>,
    pub(crate) plugin_runtime: Arc<plugin_runtime_control::PluginRuntimeControl>,
    pub(crate) weixin: Arc<weixin::WeixinRuntime>,
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    let config = ServerConfig::from_env();
    ensure_server_dirs(&config)?;
    let state = web::Data::new(build_state(&config).map_err(std::io::Error::other)?);
    request_receipts::resume_after_restart(state.clone())
        .await
        .map_err(std::io::Error::other)?;
    realtime_api::recover_sessions(state.clone());
    generation_queue::start_worker(state.clone());
    upload_cleanup::start_worker(state.clone());
    video_creation::recover_pending(state.clone());
    account_status_refresh::start_worker(state.clone());
    plugin_runtime_control::start_worker(state.clone());
    weixin::start_workers(state.clone());
    let console_dir = config.console_dir.clone();
    let bind = format!("{}:{}", config.host, config.port);

    println!("[mediagen-server] listening on http://{bind}");
    HttpServer::new(move || {
        App::new()
            .app_data(state.clone())
            .app_data(web::Data::new(console_routes::ConsoleRoot(
                console_dir.clone(),
            )))
            .wrap(actix_web::middleware::from_fn(request_identity::middleware))
            .wrap_fn(|request, service| {
                if admin_access::request_allowed(&request) {
                    Either::Left(
                        service
                            .call(request)
                            .map(|response| response.map(|value| value.map_into_left_body())),
                    )
                } else {
                    Either::Right(ready(Ok(request.into_response(
                        admin_access::unauthorized_response().map_into_right_body(),
                    ))))
                }
            })
            .configure(admin_auth::configure)
            .configure(admin_routes::configure)
            .configure(configure_routes)
            .service(
                Files::new("/", &console_dir)
                    .index_file("index.html")
                    .default_handler(web::to(console_routes::fallback)),
            )
    })
    .bind(bind)?
    .run()
    .await
}

fn ensure_server_dirs(config: &ServerConfig) -> std::io::Result<()> {
    // 清除异常退出时遗留的参考图，正常任务结束时仍会立即清理。
    image_assets::cleanup_stale_temp_files();
    std::fs::create_dir_all(&config.data_dir)?;
    std::fs::create_dir_all(&config.logs_dir)?;
    std::fs::create_dir_all(&config.profiles_dir)?;
    Ok(())
}

fn build_state(config: &ServerConfig) -> Result<ServerState, String> {
    let plugin_loader = PluginLoader::load_from(&config.plugins_dir).unwrap_or_else(|err| {
        eprintln!("[mediagen-server] 插件加载失败: {err}");
        PluginLoader::empty()
    });
    let model_catalog = model_api::Catalog::load(&config.data_dir.join("model-catalog.json"));
    model_catalog.retain_current_plugins(&plugin_loader);
    let credential_cipher = CredentialCipher::new(&config.data_dir)?;
    let generation_queue_enabled = true;
    let store = AppStore::load(config.data_dir.join("mediagen.sqlite"));
    store.apply_plugin_defaults(&plugin_loader);
    Ok(ServerState {
        api_bind: (config.host.clone(), config.port),
        admin: Arc::new(admin_auth::initialize(&config.data_dir)?),
        plugin_loader: Arc::new(plugin_loader),
        browser_gateway: Arc::new(BrowserGateway::new(BrowserGatewayConfig {
            profile_root: config.profiles_dir.clone(),
            ..BrowserGatewayConfig::default()
        })),
        store: Arc::new(store),
        // 固定回调端口只在插件声明的 OAuth 登录流程期间按需监听。
        oauth_logins: OAuthLoginStore::new(config.oauth_callback_bind.clone()),
        model_catalog,
        realtime: realtime_api::Sessions::default(),
        file_root: config.data_dir.join("openai-files"),
        image_task_queue: Arc::new(ImageTaskQueue::default()),
        video_task_queue: Arc::new(ImageTaskQueue::default()),
        credential_cipher: Arc::new(credential_cipher),
        generation_queue_enabled,
        generation_queue_notify: Arc::new(Notify::new()),
        account_refresh: Arc::new(account_status_refresh::AccountRefreshRuntime::default()),
        plugin_runtime: Arc::new(plugin_runtime_control::PluginRuntimeControl::default()),
        weixin: Arc::new(weixin::WeixinRuntime::new().unwrap_or_else(|error| {
            eprintln!("[mediagen-server] 微信功能以离线模式启动: {error}");
            weixin::WeixinRuntime::offline()
        })),
    })
}

fn configure_routes(cfg: &mut web::ServiceConfig) {
    configure_management_routes(cfg);
    configure_openai_routes(cfg);
}

fn configure_management_routes(cfg: &mut web::ServiceConfig) {
    // 显式关闭 JSON 提取器的固定大小上限，省略配置会恢复 Actix 默认的 2 MiB。
    cfg.app_data(web::JsonConfig::default().limit(usize::MAX));
    cfg.route("/health", web::get().to(health))
        .route("/api/setup", web::post().to(setup))
        .route("/api/plugins", web::get().to(plugins))
        .route("/api/accounts", web::get().to(accounts))
        .route("/api/accounts/summary", web::get().to(account_summary))
        .route(
            "/api/accounts/check-login",
            web::post().to(check_accounts_login),
        )
        .route("/api/accounts/{id}", web::get().to(account))
        .route(
            "/api/accounts/{id}/refresh-quota",
            web::post().to(account_status_refresh::refresh_quota),
        )
        .route(
            "/api/accounts/{id}/runtime",
            web::get().to(plugin_runtime_control::get_account_runtime),
        )
        .route(
            "/api/accounts/{id}/runtime/start",
            web::post().to(plugin_runtime_control::start_account_runtime),
        )
        .route(
            "/api/accounts/{id}/runtime/stop",
            web::post().to(plugin_runtime_control::stop_account_runtime),
        )
        .route("/api/accounts/{id}", web::post().to(update_account))
        .route("/api/accounts/{id}", web::delete().to(delete_account))
        .route(
            "/api/accounts/{id}/models",
            web::get().to(model_api::account_models),
        )
        .route("/api/accounts/{id}/toggle", web::post().to(toggle_account))
        .route("/api/tasks", web::get().to(tasks))
        .route("/api/tasks/{id}/result", web::get().to(routes::task_result))
        .route(
            "/api/tasks/filter-options",
            web::get().to(routes::task_filter_options),
        )
        .route("/api/tasks/{id}", web::get().to(routes::task_detail))
        .route("/api/tasks/{id}/cancel", web::post().to(cancel_task))
        .route(
            "/api/generation-queue",
            web::get().to(generation_queue::admin_list_queue),
        )
        .route(
            "/api/generation-queue/actions",
            web::post().to(generation_queue::admin_queue_action),
        )
        .route("/api/settings", web::get().to(settings))
        .route("/api/settings", web::post().to(update_settings))
        .configure(weixin::configure)
        .route(
            "/api/system/info",
            web::get().to(system_control::system_info),
        )
        .route("/api/system/exit", web::post().to(system_control::exit_app))
        .route(
            "/api/oauth/callback",
            web::get().to(oauth_login::oauth_callback),
        )
        .configure(browser_sessions::configure);
}

fn configure_openai_routes(cfg: &mut web::ServiceConfig) {
    cfg.route(
        "/v1/responses/compact",
        web::post().to(protocol_api::compact),
    );
    cfg.route("/v1/responses", web::post().to(protocol_api::responses))
        .route(
            "/v1/responses",
            web::get().to(protocol_websocket::responses),
        )
        .route("/v1/chat/completions", web::post().to(protocol_api::chat))
        .route("/v1/audio/speech", web::post().to(protocol_api::speech))
        .route(
            "/v1/audio/transcriptions",
            web::post().to(audio_api::transcribe),
        );
    cfg.route(
        "/v1/audio/translations",
        web::post().to(audio_api::transcribe),
    );
    cfg.route(
        "/v1/response-requests/{id}",
        web::get().to(request_receipts::lookup),
    );
    cfg.route(
        "/v1/responses/{response_id}",
        web::get().to(protocol_storage::retrieve),
    )
    .route(
        "/v1/responses/{response_id}",
        web::delete().to(protocol_storage::delete),
    )
    .route(
        "/v1/responses/{response_id}/input_items",
        web::get().to(protocol_storage::inputs),
    );
    cfg.configure(realtime_api::configure);
    configure_openai_resource_routes(cfg);
    configure_openai_media_routes(cfg);
    configure_generation_task_routes(cfg);
    cfg.service(web::scope("/v1").default_service(web::route().to(|| async {
        protocol_api::error(404, "unsupported_endpoint", "当前插件未提供此接口")
    })));
}

fn configure_openai_resource_routes(cfg: &mut web::ServiceConfig) {
    cfg.route("/v1/models", web::get().to(model_api::list))
        .route("/v1/models/{model}", web::get().to(model_api::retrieve))
        .route("/v1/files", web::post().to(file_api::upload_file))
        .route("/v1/files", web::get().to(file_api::list_files))
        .route(
            "/v1/files/{file_id}",
            web::get().to(file_api::retrieve_file),
        )
        .route(
            "/v1/files/{file_id}",
            web::delete().to(file_api::delete_file),
        )
        .route(
            "/v1/files/{file_id}/content",
            web::get().to(file_api::retrieve_file_content),
        );
}

fn configure_openai_media_routes(cfg: &mut web::ServiceConfig) {
    cfg.route(
        "/v1/images/generations",
        web::post().to(image_api::generate_image),
    )
    .route("/v1/images/edits", web::post().to(image_api::edit_image))
    .route(
        "/v1/images/variations",
        web::post().to(image_api::variation_image),
    )
    .route("/v1/videos", web::post().to(video_creation::create_video))
    .route("/v1/videos", web::get().to(video_api::list_videos))
    .route(
        "/v1/videos/{video_id}/content",
        web::get().to(video_api::retrieve_video_content),
    )
    .route(
        "/v1/videos/{video_id}/cancel",
        web::post().to(video_api::cancel_video),
    )
    .route(
        "/v1/videos/{video_id}",
        web::get().to(video_api::retrieve_video),
    )
    .route(
        "/v1/videos/{video_id}",
        web::delete().to(video_api::delete_video),
    );
}

fn configure_generation_task_routes(cfg: &mut web::ServiceConfig) {
    cfg.route(
        "/api/v2/generation-queue",
        web::get().to(generation_queue::list_queue),
    )
    .route(
        "/api/v2/generation-queue/actions",
        web::post().to(generation_queue::queue_action),
    )
    .route(
        "/api/v2/generation-tasks/batch",
        web::post().to(generation_queue::batch_task_details),
    )
    .route(
        "/api/v2/generation-tasks/{task_id}",
        web::get().to(generation_queue::task_detail),
    );
}

struct ServerConfig {
    host: String,
    port: u16,
    data_dir: PathBuf,
    logs_dir: PathBuf,
    profiles_dir: PathBuf,
    plugins_dir: PathBuf,
    console_dir: PathBuf,
    oauth_callback_bind: String,
}

impl ServerConfig {
    fn from_env() -> Self {
        let root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let data_dir = env_path("MEDIAGEN_DATA_DIR", root.join("data"));
        Self {
            host: std::env::var("MEDIAGEN_HOST").unwrap_or_else(|_| "0.0.0.0".to_string()),
            port: std::env::var("MEDIAGEN_PORT")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(18080),
            logs_dir: env_path("MEDIAGEN_LOGS_DIR", root.join("logs")),
            profiles_dir: env_path("MEDIAGEN_PROFILES_DIR", data_dir.join("profiles")),
            plugins_dir: env_path("MEDIAGEN_PLUGINS_DIR", root.join("plugins")),
            console_dir: env_path("MEDIAGEN_CONSOLE_DIR", root.join("apps/console/dist")),
            oauth_callback_bind: std::env::var("MEDIAGEN_OAUTH_CALLBACK_BIND")
                .unwrap_or_else(|_| "127.0.0.1:1455".to_string()),
            data_dir,
        }
    }
}

fn env_path(name: &str, fallback: PathBuf) -> PathBuf {
    std::env::var_os(name)
        .map(PathBuf::from)
        .unwrap_or(fallback)
}

#[cfg(test)]
mod protocol_api_tests;
#[cfg(test)]
mod protocol_restart_tests;
