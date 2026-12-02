"""Router.chat.completions.create — a synchronous single-turn request."""

from tokedex import Router


def main() -> None:
    with Router() as router:
        response = router.chat.completions.create(
            model="openai/gpt-6-luna",
            messages=[{"role": "user", "content": 'Reply with exactly the word "hello".'}],
        )
        print(response.choices[0].message.content)


if __name__ == "__main__":
    main()
