{ pkgs }:
let
  version = "0.2.0";
  src = pkgs.fetchFromGitHub {
    owner = "FiloSottile";
    repo = "yubikey-agent";
    rev = "v${version}";
    hash = "sha256-YIIw2pqEoG1jZs9uQfhaXM5Tfj6aXTIrpQ4UrAbY/nY=";
  };
  inherit
    (pkgs.buildGoModule {
      pname = "yubikey-agent";
      inherit version src;
      vendorHash = "sha256-yPzy0r5ogxSE6A433OalqcGVuEvtLm+Vn2fRSXfWdk4=";
    })
    goModules
    ;
in
pkgs.stdenvNoCC.mkDerivation {
  pname = "gsc-384-agent";
  inherit version src;
  nativeBuildInputs = [
    pkgs.go
    pkgs.nodejs_24
    pkgs.binaryen
  ];
  patches = [ ./agent.patch ];
  postPatch = ''
    rm prompt_pinentry{,_test}.go
    cp ${./agent.go} browser_js.go
    cp ${./agent_test.go} browser_js_test.go
    cp ${./pcsc.go} internal/piv/pcsc_js.go
    ln -s ${goModules} vendor
  '';
  buildPhase = ''
    export GOCACHE="$TMPDIR/cache" GOPATH="$TMPDIR/go" GOTOOLCHAIN=local
    export GOOS=js GOARCH=wasm CGO_ENABLED=0
    go vet -mod=vendor . ./internal/piv
    go test -mod=vendor -exec="$(go env GOROOT)/lib/wasm/go_js_wasm_exec" -run '^TestBrowserHybrid$' .
    go build -mod=vendor -trimpath \
      -buildvcs=false -ldflags="-s -w" -o agent.wasm .
    BINARYEN_CORES="$NIX_BUILD_CORES" wasm-opt -Oz \
      --enable-bulk-memory --enable-nontrapping-float-to-int \
      agent.wasm -o agent.wasm
  '';
  installPhase = ''
    mkdir "$out"
    cp agent.wasm "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/"
    cat LICENSE internal/piv/LICENSE \
      vendor/golang.org/x/crypto/LICENSE > "$out/agent.txt"
  '';
}
