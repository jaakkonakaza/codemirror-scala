enum Greeting:
  case Hello, Goodbye

def message(greeting: Greeting): String = greeting match
  case Greeting.Hello   => "hello"
  case Greeting.Goodbye => "goodbye"

