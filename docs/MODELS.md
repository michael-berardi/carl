# Models

Carl has no built-in model. Set `provider` and `model` in `carl.json`, with `carl setup --provider P --model M`, or with `CARL_PROVIDER` and `CARL_MODEL`. Carl passes them to [Gauss](https://github.com/michael-berardi/gauss), which talks to the model; see its guide for providers and logins. When neither is set, Gauss uses its own configuration.

`carl login <provider> --api-key KEY` saves a key in `~/.carl/.env`. `carl login` alone shows which keys are set.
