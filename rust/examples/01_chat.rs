//! Native Chat Completions through the catalogue Router.
use tokedex::{Router, wire};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let router = Router::builder().build()?;
    let request =
        wire::ChatCompletionsRequest::new("openai/gpt-6-luna", vec![wire::Message::user("Hello")]);
    let response = router.chat().completions().create(request).await?;
    println!("{:?}", response.choices);
    Ok(())
}
