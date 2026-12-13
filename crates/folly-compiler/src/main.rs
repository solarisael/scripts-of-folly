mod compile;

use std::io::Write;
use std::path::Path;
use std::process::ExitCode;
use std::{env, fs, io};

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let (Some(path), None) = (args.next(), args.next()) else {
        eprintln!("usage: folly-compiler INPUT.md");
        return ExitCode::from(2);
    };

    match run(Path::new(&path)) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

fn run(path: &Path) -> Result<(), String> {
    let shown = path.display();
    let source = fs::read_to_string(path).map_err(|error| format!("{shown}: {error}"))?;
    let chapter = compile::compile(&source)
        .map_err(|error| format!("{shown}:{}: {}", error.line, error.message))?;
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &chapter).map_err(|error| format!("stdout: {error}"))?;
    writeln!(output).map_err(|error| format!("stdout: {error}"))
}
