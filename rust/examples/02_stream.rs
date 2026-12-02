//! Native Responses events; dropping the stream closes the operation.
use tokedex::{Router, StreamExt, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request = wire::ResponsesRequest::new("openai/gpt-6-luna", "Count from one to ten.");
    let mut stream = router.responses().stream(request);
    while let Some(event) = stream.next().await {
        println!("{:?}", event?);
    }
    Ok(())
}
