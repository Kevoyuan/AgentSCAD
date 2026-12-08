#!/usr/bin/env node
import fs from "node:fs";

const targetPath = process.argv[2];
if (!targetPath) {
  console.error("Usage: node patch-openscad.mjs <path/to/src/openscad.cc>");
  process.exit(1);
}

let src = fs.readFileSync(targetPath, "utf8");
if (src.includes("run_daemon_loop(")) {
  console.log("openscad.cc already patched for --daemon mode.");
  process.exit(0);
}

const includeAnchor = '#include "utils/printutils.h"';
if (!src.includes(includeAnchor)) {
  throw new Error(`Anchor not found: ${includeAnchor}`);
}
src = src.replace(
  includeAnchor,
  `${includeAnchor}
#include <cstdint>
#include <mutex>
#include <system_error>
#include "json/json.hpp"
#include "core/SourceFileCache.h"
#include "geometry/GeometryCache.h"
#ifdef ENABLE_CGAL
#include "geometry/cgal/CGALCache.h"
#endif`,
);

const mainAnchor = "int openscad_main(int argc, char **argv)";
if (!src.includes(mainAnchor)) {
  throw new Error(`Anchor not found: ${mainAnchor}`);
}

const daemonHelper = `namespace {

struct DaemonLogContext {
  std::mutex mutex;
  std::string buffer;
  static constexpr size_t kMaxBytes = 65536;
};

void daemon_output_handler(const Message& msgObj, void *userdata)
{
  if (msgObj.group == message_group::HtmlLink) return;
  auto *ctx = static_cast<DaemonLogContext *>(userdata);
  const std::string line = msgObj.str() + "\\n";
  std::lock_guard<std::mutex> lock(ctx->mutex);
  if (ctx->buffer.size() < DaemonLogContext::kMaxBytes) {
    const size_t remaining = DaemonLogContext::kMaxBytes - ctx->buffer.size();
    ctx->buffer.append(line.data(), std::min(remaining, line.size()));
  }
}

int run_daemon_loop(const fs::path& original_path)
{
  parser_init();
  localization_init();
  GeometryCache::instance()->setMaxSizeMB(128);
  RenderBackend3D last_backend = RenderSettings::inst()->backend3D;

  nlohmann::json ready = {
    {"type", "ready"},
    {"version", openscad_versionnumber},
  };
  std::cout << ready.dump() << "\\n" << std::flush;

  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;

    nlohmann::json req;
    try {
      req = nlohmann::json::parse(line);
    } catch (const std::exception& e) {
      nlohmann::json err = {
        {"type", "result"},
        {"id", nullptr},
        {"code", 1},
        {"stderr", std::string("Invalid JSON request: ") + e.what()},
      };
      std::cout << err.dump() << "\\n" << std::flush;
      continue;
    }

    const int64_t job_id = req.value("id", static_cast<int64_t>(0));
    const std::string out_file = req.value("outFile", std::string(""));
    const std::string in_file = req.value("inFile", std::string(""));
    const bool has_inline_source = req.contains("source") && req["source"].is_string();
    const std::string inline_source =
      has_inline_source ? req["source"].get<std::string>() : std::string("");
    const std::string backend_name = req.value("backend", std::string("Manifold"));
    const std::string format_name = req.value("exportFormat", std::string("binstl"));

    DaemonLogContext log_ctx;
    set_output_handler(&daemon_output_handler, nullptr, &log_ctx);
    resetSuppressedMessages();
    commandline_commands.clear();
    OpenSCAD::debug.clear();
    OpenSCAD::quiet = false;
    OpenSCAD::hardwarnings = false;
    SourceFileCache::instance()->clear();
    SourceFileCache::instance()->clear_markers();

    int rc = 0;
    SourceFile *root_file = nullptr;

    try {
      if (out_file.empty() || (!has_inline_source && in_file.empty())) {
        LOG(message_group::Error, "Daemon request requires outFile and either inFile or source.");
        rc = 1;
      }

      if (rc == 0 && !backend_name.empty()) {
        auto parsed_backend = renderBackend3DFromString(backend_name);
        if (!parsed_backend) {
          LOG(message_group::Error, "Unknown rendering backend '%1$s'.", backend_name.c_str());
          rc = 1;
        } else {
          if (parsed_backend.value() != last_backend) {
            GeometryCache::instance()->clear();
#ifdef ENABLE_CGAL
            CGALCache::instance()->clear();
#endif
            last_backend = parsed_backend.value();
          }
          RenderSettings::inst()->backend3D = parsed_backend.value();
        }
      }

      FileFormat export_format = FileFormat::BINARY_STL;
      if (rc == 0 && !fileformat::fromIdentifier(format_name, export_format)) {
        LOG(message_group::Error, "Unknown exportFormat '%1$s'.", format_name.c_str());
        rc = 1;
      }

      if (rc == 0 && req.contains("defines") && req["defines"].is_array()) {
        for (const auto& item : req["defines"]) {
          if (item.is_string()) {
            commandline_commands += item.get<std::string>();
            commandline_commands += ";\\n";
          }
        }
      }

      std::string text;
      const std::string logical_filename = in_file.empty() ? std::string("<stdin>") : in_file;

      if (rc == 0) {
        if (has_inline_source) {
          text = inline_source;
        } else {
          std::ifstream ifs(std::filesystem::u8path(in_file));
          if (!ifs.is_open()) {
            LOG(message_group::Error, "Can't open input file '%1$s'!", in_file);
            rc = 1;
          } else {
            text = std::string((std::istreambuf_iterator<char>(ifs)), std::istreambuf_iterator<char>());
          }
        }
      }

      if (rc == 0) {
        text += "\\n\\x03\\n" + commandline_commands;
        if (!parse(root_file, text, logical_filename, logical_filename, false) || !root_file) {
          LOG(message_group::Error, "Can't parse file '%1$s'!", logical_filename);
          rc = 1;
        }
      }

      if (rc == 0) {
        CommentParser::collectParameters(text.c_str(), root_file);
        root_file->handleDependencies();

        const ViewOptions viewOptions{};
        Camera camera{};
        camera.viewall = true;
        camera.autocenter = true;
        const std::string empty_str;
        const CmdLineExportOptions export_options{};
        const AnimateArgs animate{};
        const std::vector<std::string> summary_opts{};
        const CommandLine cmd{
          has_inline_source && in_file.empty(),
          in_file.empty() ? empty_str : in_file,
          false,
          out_file,
          original_path,
          empty_str,
          empty_str,
          viewOptions,
          camera,
          export_format,
          export_options,
          animate,
          summary_opts,
          empty_str,
        };
        RenderVariables render_variables = {
          .preview = false,
          .camera = camera,
        };
        render_variables.time = 0;
        rc = do_export(cmd, render_variables, export_format, root_file);
      }
    } catch (const HardWarningException&) {
      rc = 1;
    } catch (const std::exception& e) {
      LOG(message_group::Error, "OpenSCAD daemon exception: %1$s", e.what());
      rc = 1;
    }

    if (root_file) {
      delete root_file;
      root_file = nullptr;
    }
    SourceFileCache::instance()->clear();
    SourceFileCache::instance()->clear_markers();
    std::error_code cwd_ec;
    fs::current_path(original_path, cwd_ec);
    set_output_handler(nullptr, nullptr, nullptr);

    std::string stderr_copy;
    {
      std::lock_guard<std::mutex> lock(log_ctx.mutex);
      stderr_copy = log_ctx.buffer;
    }
    nlohmann::json reply = {
      {"type", "result"},
      {"id", job_id},
      {"code", rc},
      {"stderr", stderr_copy},
    };
    std::cout << reply.dump() << "\\n" << std::flush;
  }

  return 0;
}

}  // namespace

`;

src = src.replace(mainAnchor, `${daemonHelper}${mainAnchor}`);

const optAnchor = '("help,h", "print this help message and exit")';
if (!src.includes(optAnchor)) {
  throw new Error(`Anchor not found: ${optAnchor}`);
}
src = src.replace(
  optAnchor,
  `${optAnchor}
    ("daemon", "Run persistent headless NDJSON render worker on stdin/stdout")`,
);

const cmdAnchor = "  auto cmdlinemode = false;";
if (!src.includes(cmdAnchor)) {
  throw new Error(`Anchor not found: ${cmdAnchor}`);
}
src = src.replace(
  cmdAnchor,
  `  if (vm.count("daemon")) {
    return run_daemon_loop(original_path);
  }

${cmdAnchor}`,
);

fs.writeFileSync(targetPath, src, "utf8");
console.log("Successfully patched openscad.cc for --daemon mode.");
