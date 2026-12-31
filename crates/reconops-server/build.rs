fn main() -> Result<(), Box<dyn std::error::Error>> {
    println!("cargo:rerun-if-changed=../../proto/reconops.proto");
    #[cfg(feature = "grpc")]
    {
        let fds = protox::compile(["../../proto/reconops.proto"], ["../../proto"])?;
        tonic_prost_build::configure()
            .build_server(true)
            .build_client(true)
            .compile_fds(fds)?;
    }
    Ok(())
}
