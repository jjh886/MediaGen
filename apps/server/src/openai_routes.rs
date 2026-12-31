use actix_web::web;

use crate::{
    audio_api, file_api, generation_queue, image_api, model_api, protocol_api, protocol_storage,
    protocol_websocket, realtime_api, request_receipts, video_api, video_creation,
};

pub(crate) fn configure(cfg: &mut web::ServiceConfig) {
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
