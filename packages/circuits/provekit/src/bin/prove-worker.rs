use anyhow::{ensure, Context, Result};
use provekit_common::{
    file::{read, write},
    Prover,
};
use provekit_prover::Prove;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    io::{self, BufRead, BufReader, BufWriter, Read, Write},
    os::unix::net::{UnixListener, UnixStream},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tempfile::Builder;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    witness: PathBuf,
    output: PathBuf,
}

fn respond(out: &mut impl Write, value: Value) -> Result<()> {
    serde_json::to_writer(&mut *out, &value)?;
    writeln!(out)?;
    out.flush()?;
    Ok(())
}

fn prove(key: Prover, request: Request) -> Result<()> {
    let extension = request.output.extension().and_then(|s| s.to_str());
    ensure!(
        matches!(extension, Some("np" | "json")),
        "expected .np or .json output"
    );
    ensure!(!request.output.exists(), "output already exists");
    let parent = request
        .output
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut staged = Builder::new().suffix(".np").tempfile_in(parent)?;
    let proof = key.prove_with_toml(request.witness)?;
    if extension == Some("json") {
        let mut out = BufWriter::new(staged.as_file_mut());
        serde_json::to_writer(&mut out, &proof)?;
        out.flush()?;
    } else {
        write(&proof, staged.path())?;
    }
    staged.persist_noclobber(request.output)?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SocketRequest {
    circuit: String,
    witness: PathBuf,
    output: PathBuf,
}

fn serve_request(
    stream: &UnixStream,
    release: &Path,
    keys: &mut HashMap<String, Prover>,
) -> Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut line = String::new();
    BufReader::new(stream).take(16384).read_line(&mut line)?;
    ensure!(line.ends_with('\n'), "incomplete request");
    let job: SocketRequest = serde_json::from_str(&line)?;
    ensure!(
        matches!(job.circuit.as_str(), "observation" | "leaf-feed" | "chain"),
        "unknown circuit"
    );
    let key = match keys.entry(job.circuit) {
        std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
        std::collections::hash_map::Entry::Vacant(entry) => {
            let template = read(&release.join(format!("{}.pkp", entry.key())))?;
            entry.insert(template)
        }
    };
    prove(
        key.clone(),
        Request {
            witness: job.witness,
            output: job.output,
        },
    )
}

fn serve(release: &Path, socket: &Path) -> Result<()> {
    let mut keys = HashMap::from([("leaf-feed".into(), read(&release.join("leaf-feed.pkp"))?)]);
    let listener = UnixListener::bind(socket)?;
    for connection in listener.incoming() {
        let mut stream = connection?;
        let result = serve_request(&stream, release, &mut keys);
        let response = match result {
            Ok(()) => json!({"ok": true}),
            Err(error) => json!({"ok": false, "error": format!("{error:#}")}),
        };
        // A canceled request can close the socket while its prover is finishing.
        let _ = respond(&mut stream, response);
    }
    Ok(())
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [mode, release, socket] if mode == "--serve" => {
            return serve(Path::new(release), Path::new(socket))
        }
        [mode, key, witness, output] if mode == "--once" => {
            return prove(
                read(Path::new(key))?,
                Request {
                    witness: witness.into(),
                    output: output.into(),
                },
            );
        }
        _ => (),
    }
    let mut args = env::args_os().skip(1);
    let key_path = args.next().context("usage: prove-worker PROVING_KEY")?;
    ensure!(args.next().is_none(), "expected one proving key");
    let template: Prover = read(Path::new(&key_path))?;
    let mut input = io::stdin().lock().lines();
    let mut output = io::stdout().lock();
    loop {
        let refill = Instant::now();
        let key = template.clone();
        respond(
            &mut output,
            json!({"ready": true, "refill_ms": refill.elapsed().as_millis()}),
        )?;
        let Some(line) = input.next().transpose()? else {
            return Ok(());
        };
        let start = Instant::now();
        let result = serde_json::from_str(&line)
            .map_err(anyhow::Error::from)
            .and_then(|request| prove(key, request));
        let response = match result {
            Ok(()) => json!({"ok": true, "online_ms": start.elapsed().as_millis()}),
            Err(error) => json!({"ok": false, "error": format!("{error:#}")}),
        };
        respond(&mut output, response)?;
    }
}
