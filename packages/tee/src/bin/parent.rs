#[tokio::main(worker_threads = 2)]
async fn main() -> anyhow::Result<()> {
    nanofetch_tee::parent::run().await
}
