#include "orzen_onnx.h"

#include <bzlib.h>
#include <onnxruntime/onnxruntime_cxx_api.h>

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace {

constexpr size_t kMaxTensorBytes = 512ULL * 1024ULL * 1024ULL;
constexpr size_t kMaxKVCacheBytes = 1024ULL * 1024ULL * 1024ULL;
constexpr int64_t kMaxKVHeads = 256;
constexpr int64_t kMaxKVHeadDim = 4096;

bool checked_mul(size_t a, size_t b, size_t* out) {
    if (a != 0 && b > std::numeric_limits<size_t>::max() / a) return false;
    *out = a * b;
    return true;
}

char* copy_error(const std::string& msg) {
    char* out = static_cast<char*>(std::malloc(msg.size() + 1));
    if (out) {
        std::memcpy(out, msg.c_str(), msg.size() + 1);
    }
    return out;
}

void set_error(char** out_error, const std::string& msg) {
    if (out_error) {
        *out_error = copy_error(msg);
    }
}

Ort::Env& shared_env() {
    static Ort::Env env(ORT_LOGGING_LEVEL_ERROR, "orzen-voice");
    return env;
}

size_t elem_size_for_type(int dtype) {
    switch (dtype) {
        case ORZEN_ORT_FLOAT: return 4;
        case ORZEN_ORT_UINT8: return 1;
        case ORZEN_ORT_INT8: return 1;
        case ORZEN_ORT_INT32: return 4;
        case ORZEN_ORT_INT64: return 8;
        case ORZEN_ORT_BOOL: return 1;
        case ORZEN_ORT_FLOAT16: return 2;
        default: return 0;
    }
}

ONNXTensorElementDataType to_ort_type(int dtype) {
    switch (dtype) {
        case ORZEN_ORT_FLOAT: return ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT;
        case ORZEN_ORT_UINT8: return ONNX_TENSOR_ELEMENT_DATA_TYPE_UINT8;
        case ORZEN_ORT_INT8: return ONNX_TENSOR_ELEMENT_DATA_TYPE_INT8;
        case ORZEN_ORT_INT32: return ONNX_TENSOR_ELEMENT_DATA_TYPE_INT32;
        case ORZEN_ORT_INT64: return ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64;
        case ORZEN_ORT_BOOL: return ONNX_TENSOR_ELEMENT_DATA_TYPE_BOOL;
        case ORZEN_ORT_FLOAT16: return ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT16;
        default: return ONNX_TENSOR_ELEMENT_DATA_TYPE_UNDEFINED;
    }
}

int from_ort_type(ONNXTensorElementDataType ty) {
    switch (ty) {
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT: return ORZEN_ORT_FLOAT;
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_UINT8: return ORZEN_ORT_UINT8;
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_INT8: return ORZEN_ORT_INT8;
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_INT32: return ORZEN_ORT_INT32;
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64: return ORZEN_ORT_INT64;
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_BOOL: return ORZEN_ORT_BOOL;
        case ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT16: return ORZEN_ORT_FLOAT16;
        default: return 0;
    }
}

float fp16_to_f32(uint16_t h) {
    uint32_t s = static_cast<uint32_t>(h & 0x8000u) << 16;
    uint32_t e = (h >> 10) & 0x1Fu;
    uint32_t m = h & 0x3FFu;
    uint32_t f;
    if (e == 0) {
        if (m == 0) {
            f = s;
        } else {
            e = 1;
            while (!(m & 0x400u)) {
                m <<= 1;
                e--;
            }
            m &= 0x3FFu;
            f = s | ((e + 112u) << 23) | (m << 13);
        }
    } else if (e == 31) {
        f = s | 0x7F800000u | (m << 13);
    } else {
        f = s | ((e + 112u) << 23) | (m << 13);
    }
    float out;
    std::memcpy(&out, &f, sizeof(out));
    return out;
}

struct IOInfo {
    std::string name;
    int dtype = 0;
    std::vector<int64_t> dims;
};

} // namespace

struct OrzenOrtSession {
    std::unique_ptr<Ort::Session> session;
    std::vector<IOInfo> inputs;
    std::vector<IOInfo> outputs;
};

struct OrzenOrtTensor {
    int dtype = 0;
    std::vector<int64_t> dims;
    std::vector<uint8_t> bytes;
};

struct OrzenOrtKVCache {
    int layers = 0;
    int64_t max_len = 0;
    int64_t kv_heads = 0;
    int64_t head_dim = 0;
    int dtype = 0;
    size_t elem_size = 0;
    std::vector<std::vector<uint8_t>> buffers;
};

struct OrzenBZ2Reader {
    FILE* file = nullptr;
    BZFILE* bz = nullptr;
    bool eof = false;
};

void orzen_ort_free_string(char* str) {
    std::free(str);
}

OrzenOrtSession* orzen_ort_session_create(
    const char* model_path,
    int threads,
    int use_coreml,
    int opt_level,
    char** out_error
) {
    if (!model_path || !*model_path) {
        set_error(out_error, "模型路径为空");
        return nullptr;
    }
    try {
        Ort::SessionOptions opts;
        opts.SetIntraOpNumThreads(std::max(1, std::min(8, threads > 0 ? threads : 4)));
        opts.SetInterOpNumThreads(1);
        opts.SetGraphOptimizationLevel(
            opt_level == 0 ? GraphOptimizationLevel::ORT_DISABLE_ALL :
            opt_level == 1 ? GraphOptimizationLevel::ORT_ENABLE_BASIC :
                             GraphOptimizationLevel::ORT_ENABLE_ALL
        );
        if (use_coreml) {
            std::unordered_map<std::string, std::string> cfg;
            opts.AppendExecutionProvider("CoreML", cfg);
        }

        auto wrapper = std::make_unique<OrzenOrtSession>();
        wrapper->session = std::make_unique<Ort::Session>(shared_env(), model_path, opts);
        Ort::AllocatorWithDefaultOptions alloc;

        size_t n_in = wrapper->session->GetInputCount();
        wrapper->inputs.reserve(n_in);
        for (size_t i = 0; i < n_in; i++) {
            IOInfo info;
            auto nm = wrapper->session->GetInputNameAllocated(i, alloc);
            info.name = nm.get() ? nm.get() : "";
            auto type_info = wrapper->session->GetInputTypeInfo(i);
            if (type_info.GetONNXType() == ONNX_TYPE_TENSOR) {
                auto ti = type_info.GetTensorTypeAndShapeInfo();
                info.dtype = from_ort_type(ti.GetElementType());
                info.dims = ti.GetShape();
            }
            wrapper->inputs.push_back(std::move(info));
        }

        size_t n_out = wrapper->session->GetOutputCount();
        wrapper->outputs.reserve(n_out);
        for (size_t i = 0; i < n_out; i++) {
            IOInfo info;
            auto nm = wrapper->session->GetOutputNameAllocated(i, alloc);
            info.name = nm.get() ? nm.get() : "";
            auto type_info = wrapper->session->GetOutputTypeInfo(i);
            if (type_info.GetONNXType() == ONNX_TYPE_TENSOR) {
                auto ti = type_info.GetTensorTypeAndShapeInfo();
                info.dtype = from_ort_type(ti.GetElementType());
                info.dims = ti.GetShape();
            }
            wrapper->outputs.push_back(std::move(info));
        }
        return wrapper.release();
    } catch (const std::exception& e) {
        set_error(out_error, std::string("模型加载失败：") + e.what());
        return nullptr;
    } catch (...) {
        set_error(out_error, "模型加载失败");
        return nullptr;
    }
}

void orzen_ort_session_destroy(OrzenOrtSession* session) {
    delete session;
}

int orzen_ort_session_input_count(const OrzenOrtSession* s) {
    return s ? static_cast<int>(s->inputs.size()) : 0;
}

const char* orzen_ort_session_input_name(const OrzenOrtSession* s, int index) {
    if (!s || index < 0 || static_cast<size_t>(index) >= s->inputs.size()) return "";
    return s->inputs[static_cast<size_t>(index)].name.c_str();
}

int orzen_ort_session_input_type(const OrzenOrtSession* s, int index) {
    if (!s || index < 0 || static_cast<size_t>(index) >= s->inputs.size()) return 0;
    return s->inputs[static_cast<size_t>(index)].dtype;
}

int orzen_ort_session_input_dims(const OrzenOrtSession* s, int index, int64_t* out_dims, int max_ndims) {
    if (!s || index < 0 || static_cast<size_t>(index) >= s->inputs.size()) return 0;
    const auto& dims = s->inputs[static_cast<size_t>(index)].dims;
    int n = static_cast<int>(dims.size());
    if (out_dims && max_ndims > 0) {
        int copy = std::min(n, max_ndims);
        for (int i = 0; i < copy; i++) out_dims[i] = dims[static_cast<size_t>(i)];
    }
    return n;
}

int orzen_ort_session_output_count(const OrzenOrtSession* s) {
    return s ? static_cast<int>(s->outputs.size()) : 0;
}

const char* orzen_ort_session_output_name(const OrzenOrtSession* s, int index) {
    if (!s || index < 0 || static_cast<size_t>(index) >= s->outputs.size()) return "";
    return s->outputs[static_cast<size_t>(index)].name.c_str();
}

int orzen_ort_session_output_type(const OrzenOrtSession* s, int index) {
    if (!s || index < 0 || static_cast<size_t>(index) >= s->outputs.size()) return 0;
    return s->outputs[static_cast<size_t>(index)].dtype;
}

int orzen_ort_session_output_dims(const OrzenOrtSession* s, int index, int64_t* out_dims, int max_ndims) {
    if (!s || index < 0 || static_cast<size_t>(index) >= s->outputs.size()) return 0;
    const auto& dims = s->outputs[static_cast<size_t>(index)].dims;
    int n = static_cast<int>(dims.size());
    if (out_dims && max_ndims > 0) {
        int copy = std::min(n, max_ndims);
        for (int i = 0; i < copy; i++) out_dims[i] = dims[static_cast<size_t>(i)];
    }
    return n;
}

OrzenOrtTensor* orzen_ort_tensor_create(
    int dtype,
    const int64_t* dims,
    int ndims,
    const void* data,
    size_t byte_len,
    char** out_error
) {
    size_t es = elem_size_for_type(dtype);
    if (es == 0 || ndims < 0 || ndims > 8 || (ndims > 0 && !dims)) {
        set_error(out_error, "无效的张量类型或维度");
        return nullptr;
    }
    try {
        size_t numel = 1;
        std::vector<int64_t> shape;
        shape.reserve(static_cast<size_t>(ndims));
        for (int i = 0; i < ndims; i++) {
            if (dims[i] < 0) {
                set_error(out_error, "张量维度不能为负数");
                return nullptr;
            }
            uint64_t d = static_cast<uint64_t>(dims[i]);
            if (d > std::numeric_limits<size_t>::max() || !checked_mul(numel, static_cast<size_t>(d), &numel)) {
                set_error(out_error, "张量大小溢出");
                return nullptr;
            }
            shape.push_back(dims[i]);
        }
        size_t expected = 0;
        if (!checked_mul(numel, es, &expected)) {
            set_error(out_error, "张量字节数溢出");
            return nullptr;
        }
        if (expected > kMaxTensorBytes) {
            set_error(out_error, "张量大小超出限制");
            return nullptr;
        }
        if (byte_len != expected) {
            set_error(out_error, "张量字节长度与形状不匹配");
            return nullptr;
        }
        if (expected > 0 && !data) {
            set_error(out_error, "张量数据为空");
            return nullptr;
        }
        auto t = std::make_unique<OrzenOrtTensor>();
        t->dtype = dtype;
        t->dims = std::move(shape);
        t->bytes.resize(expected);
        if (expected > 0) {
            std::memcpy(t->bytes.data(), data, expected);
        }
        return t.release();
    } catch (const std::exception&) {
        set_error(out_error, "张量内存分配失败");
        return nullptr;
    } catch (...) {
        set_error(out_error, "张量内存分配失败");
        return nullptr;
    }
}

void orzen_ort_tensor_destroy(OrzenOrtTensor* tensor) {
    delete tensor;
}

int orzen_ort_tensor_type(const OrzenOrtTensor* t) { return t ? t->dtype : 0; }
int orzen_ort_tensor_ndims(const OrzenOrtTensor* t) { return t ? static_cast<int>(t->dims.size()) : 0; }
int orzen_ort_tensor_dims(const OrzenOrtTensor* t, int64_t* out_dims, int max_ndims) {
    if (!t) return 0;
    int n = static_cast<int>(t->dims.size());
    if (out_dims && max_ndims > 0) {
        int copy = std::min(n, max_ndims);
        for (int i = 0; i < copy; i++) out_dims[i] = t->dims[static_cast<size_t>(i)];
    }
    return n;
}
const void* orzen_ort_tensor_data(const OrzenOrtTensor* t) { return (t && !t->bytes.empty()) ? t->bytes.data() : nullptr; }
size_t orzen_ort_tensor_byte_len(const OrzenOrtTensor* t) { return t ? t->bytes.size() : 0; }

int orzen_ort_tensor_argmax(const OrzenOrtTensor* t, int64_t row_index, int64_t* out_index, char** out_error) {
    if (!t || !out_index || t->dims.empty()) {
        set_error(out_error, "无效的张量");
        return -1;
    }
    int64_t vocab = t->dims.back();
    if (vocab <= 0) {
        set_error(out_error, "张量最后一维为空");
        return -1;
    }
    size_t es = elem_size_for_type(t->dtype);
    size_t rows = 1;
    for (size_t i = 0; i + 1 < t->dims.size(); i++) {
        if (t->dims[i] < 0 || !checked_mul(rows, static_cast<size_t>(t->dims[i]), &rows)) {
            set_error(out_error, "张量形状无效");
            return -1;
        }
    }
    if (rows == 0 || rows > static_cast<size_t>(std::numeric_limits<int64_t>::max())) {
        set_error(out_error, "张量行数为零");
        return -1;
    }
    int64_t row_count = static_cast<int64_t>(rows);
    int64_t r = row_index < 0 ? row_count + row_index : row_index;
    if (r < 0 || r >= row_count) {
        set_error(out_error, "张量行索引越界");
        return -1;
    }
    size_t offset = 0;
    size_t end_elems = 0;
    size_t end_bytes = 0;
    if (!checked_mul(static_cast<size_t>(r), static_cast<size_t>(vocab), &offset) ||
        offset > std::numeric_limits<size_t>::max() - static_cast<size_t>(vocab)) {
        set_error(out_error, "张量索引溢出");
        return -1;
    }
    end_elems = offset + static_cast<size_t>(vocab);
    if (es == 0 || !checked_mul(end_elems, es, &end_bytes) || end_bytes > t->bytes.size()) {
        set_error(out_error, "张量数据长度不足");
        return -1;
    }
    int64_t best = 0;
    float best_v = -std::numeric_limits<float>::infinity();
    if (t->dtype == ORZEN_ORT_FLOAT) {
        const float* p = reinterpret_cast<const float*>(t->bytes.data()) + offset;
        for (int64_t i = 0; i < vocab; i++) {
            float v = p[i];
            if (std::isfinite(v) && v > best_v) { best_v = v; best = i; }
        }
    } else if (t->dtype == ORZEN_ORT_FLOAT16) {
        const uint16_t* p = reinterpret_cast<const uint16_t*>(t->bytes.data()) + offset;
        for (int64_t i = 0; i < vocab; i++) {
            float v = fp16_to_f32(p[i]);
            if (std::isfinite(v) && v > best_v) { best_v = v; best = i; }
        }
    } else {
        set_error(out_error, "argmax 仅支持 float32 / float16 张量");
        return -1;
    }
    *out_index = best;
    return 0;
}

OrzenOrtKVCache* orzen_ort_kv_create(
    int layers,
    int64_t max_len,
    int64_t kv_heads,
    int64_t head_dim,
    int dtype,
    char** out_error
) {
    size_t es = elem_size_for_type(dtype);
    if (layers <= 0 || layers > 128 || max_len <= 0 || max_len > 8192 ||
        kv_heads <= 0 || kv_heads > kMaxKVHeads || head_dim <= 0 || head_dim > kMaxKVHeadDim ||
        (dtype != ORZEN_ORT_FLOAT && dtype != ORZEN_ORT_FLOAT16)) {
        set_error(out_error, "无效的 KV 缓存参数");
        return nullptr;
    }
    size_t buf_bytes = 0;
    size_t total_bytes = 0;
    size_t buf_count = static_cast<size_t>(layers) * 2;
    if (!checked_mul(static_cast<size_t>(max_len), static_cast<size_t>(kv_heads), &buf_bytes) ||
        !checked_mul(buf_bytes, static_cast<size_t>(head_dim), &buf_bytes) ||
        !checked_mul(buf_bytes, es, &buf_bytes) ||
        !checked_mul(buf_bytes, buf_count, &total_bytes) ||
        total_bytes > kMaxKVCacheBytes) {
        set_error(out_error, "KV 缓存大小超出限制");
        return nullptr;
    }
    try {
        auto kv = std::make_unique<OrzenOrtKVCache>();
        kv->layers = layers;
        kv->max_len = max_len;
        kv->kv_heads = kv_heads;
        kv->head_dim = head_dim;
        kv->dtype = dtype;
        kv->elem_size = es;
        kv->buffers.resize(buf_count);
        for (auto& b : kv->buffers) b.assign(buf_bytes, 0);
        return kv.release();
    } catch (const std::exception&) {
        set_error(out_error, "KV 缓存内存分配失败");
        return nullptr;
    } catch (...) {
        set_error(out_error, "KV 缓存内存分配失败");
        return nullptr;
    }
}

void orzen_ort_kv_reset(OrzenOrtKVCache* kv) {
    if (!kv) return;
    for (auto& b : kv->buffers) std::fill(b.begin(), b.end(), 0);
}

void orzen_ort_kv_destroy(OrzenOrtKVCache* kv) {
    delete kv;
}

int orzen_ort_session_run(
    OrzenOrtSession* session,
    const char* const* input_names,
    OrzenOrtTensor* const* input_tensors,
    int input_count,
    OrzenOrtKVCache* kv_cache,
    const char* const* kv_in_names,
    const char* const* kv_out_names,
    int kv_count,
    int64_t kv_start_pos,
    const char* const* output_names,
    int output_count,
    OrzenOrtTensor** out_tensors,
    char** out_error
) {
    if (!session || !session->session) {
        set_error(out_error, "推理会话无效");
        return -1;
    }
    if (input_count < 0 || output_count < 0 || kv_count < 0 ||
        (input_count > 0 && (!input_names || !input_tensors)) ||
        (output_count > 0 && (!output_names || !out_tensors))) {
        set_error(out_error, "推理参数无效");
        return -1;
    }
    for (int i = 0; i < output_count; i++) out_tensors[i] = nullptr;
    try {
        Ort::MemoryInfo mem = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
        std::vector<const char*> all_in_names;
        std::vector<Ort::Value> all_in_vals;
        all_in_names.reserve(static_cast<size_t>(input_count) + static_cast<size_t>(kv_count));
        all_in_vals.reserve(static_cast<size_t>(input_count) + static_cast<size_t>(kv_count));

        for (int i = 0; i < input_count; i++) {
            OrzenOrtTensor* t = input_tensors[i];
            if (!t) {
                set_error(out_error, "输入张量为空");
                return -1;
            }
            all_in_names.push_back(input_names[i]);
            all_in_vals.push_back(Ort::Value::CreateTensor(
                mem,
                t->bytes.empty() ? nullptr : t->bytes.data(),
                t->bytes.size(),
                t->dims.data(),
                t->dims.size(),
                to_ort_type(t->dtype)
            ));
        }

        int64_t kv_shape[4] = {1, 0, 0, 0};
        if (kv_cache && kv_count > 0) {
            if (!kv_in_names || !kv_out_names) {
                set_error(out_error, "KV 缓存名称列表无效");
                return -1;
            }
            if (static_cast<size_t>(kv_count) != kv_cache->buffers.size()) {
                set_error(out_error, "KV 缓存数量与模型层数不匹配");
                return -1;
            }
            if (kv_start_pos < 0 || kv_start_pos >= kv_cache->max_len) {
                set_error(out_error, "KV 缓存位置越界");
                return -1;
            }
            kv_shape[1] = kv_cache->max_len;
            kv_shape[2] = kv_cache->kv_heads;
            kv_shape[3] = kv_cache->head_dim;
            auto ort_kv_ty = to_ort_type(kv_cache->dtype);
            for (int i = 0; i < kv_count; i++) {
                all_in_names.push_back(kv_in_names[i]);
                all_in_vals.push_back(Ort::Value::CreateTensor(
                    mem,
                    kv_cache->buffers[static_cast<size_t>(i)].data(),
                    kv_cache->buffers[static_cast<size_t>(i)].size(),
                    kv_shape,
                    4,
                    ort_kv_ty
                ));
            }
        }

        std::vector<const char*> all_out_names;
        all_out_names.reserve(static_cast<size_t>(output_count) + static_cast<size_t>(kv_count));
        for (int i = 0; i < output_count; i++) all_out_names.push_back(output_names[i]);
        if (kv_cache && kv_count > 0) {
            for (int i = 0; i < kv_count; i++) all_out_names.push_back(kv_out_names[i]);
        }

        auto ort_outs = session->session->Run(
            Ort::RunOptions{nullptr},
            all_in_names.data(),
            all_in_vals.data(),
            all_in_vals.size(),
            all_out_names.data(),
            all_out_names.size()
        );

        // Apply KV delta updates in place before returning regular outputs.
        if (kv_cache && kv_count > 0) {
            size_t row_bytes = static_cast<size_t>(kv_cache->kv_heads) * static_cast<size_t>(kv_cache->head_dim) * kv_cache->elem_size;
            int64_t avail = kv_cache->max_len - kv_start_pos;
            for (int i = 0; i < kv_count; i++) {
                const Ort::Value& delta = ort_outs[static_cast<size_t>(output_count) + static_cast<size_t>(i)];
                if (!delta.IsTensor()) {
                    set_error(out_error, "KV 输出不是张量");
                    return -1;
                }
                auto dinfo = delta.GetTensorTypeAndShapeInfo();
                if (from_ort_type(dinfo.GetElementType()) != kv_cache->dtype) {
                    set_error(out_error, "KV 输出类型不匹配");
                    return -1;
                }
                auto dshape = dinfo.GetShape();
                if (dshape.size() != 4 || dshape[0] != 1 || dshape[1] < 0 ||
                    dshape[2] != kv_cache->kv_heads || dshape[3] != kv_cache->head_dim) {
                    set_error(out_error, "KV 输出形状不匹配");
                    return -1;
                }
                int64_t step_len = std::min(dshape[1], avail);
                if (step_len > 0) {
                    size_t copy_bytes = 0;
                    size_t dst_off = 0;
                    size_t src_bytes = 0;
                    auto& dst_buf = kv_cache->buffers[static_cast<size_t>(i)];
                    if (!checked_mul(static_cast<size_t>(step_len), row_bytes, &copy_bytes) ||
                        !checked_mul(static_cast<size_t>(kv_start_pos), row_bytes, &dst_off) ||
                        !checked_mul(dinfo.GetElementCount(), kv_cache->elem_size, &src_bytes) ||
                        copy_bytes > src_bytes ||
                        dst_off > dst_buf.size() || copy_bytes > dst_buf.size() - dst_off) {
                        set_error(out_error, "KV 输出缓冲区越界");
                        return -1;
                    }
                    const void* src = delta.GetTensorRawData();
                    std::memcpy(dst_buf.data() + dst_off, src, copy_bytes);
                }
            }
        }

        for (int i = 0; i < output_count; i++) {
            const Ort::Value& ov = ort_outs[static_cast<size_t>(i)];
            if (!ov.IsTensor()) {
                for (int j = 0; j < i; j++) { delete out_tensors[j]; out_tensors[j] = nullptr; }
                set_error(out_error, "模型输出不是张量");
                return -1;
            }
            auto ti = ov.GetTensorTypeAndShapeInfo();
            int dt = from_ort_type(ti.GetElementType());
            size_t es = elem_size_for_type(dt);
            size_t byte_len = 0;
            if (es == 0 || !checked_mul(ti.GetElementCount(), es, &byte_len) || byte_len > kMaxTensorBytes) {
                for (int j = 0; j < i; j++) { delete out_tensors[j]; out_tensors[j] = nullptr; }
                set_error(out_error, es == 0 ? "不支持的模型输出数据类型" : "模型输出张量大小超出限制");
                return -1;
            }
            auto t = std::make_unique<OrzenOrtTensor>();
            t->dtype = dt;
            t->dims = ti.GetShape();
            t->bytes.resize(byte_len);
            if (byte_len > 0) {
                std::memcpy(t->bytes.data(), ov.GetTensorRawData(), byte_len);
            }
            out_tensors[i] = t.release();
        }
        return 0;
    } catch (const std::exception& e) {
        for (int i = 0; i < output_count; i++) { delete out_tensors[i]; out_tensors[i] = nullptr; }
        set_error(out_error, std::string("推理执行失败：") + e.what());
        return -1;
    } catch (...) {
        for (int i = 0; i < output_count; i++) { delete out_tensors[i]; out_tensors[i] = nullptr; }
        set_error(out_error, "推理执行失败");
        return -1;
    }
}

OrzenBZ2Reader* orzen_bz2_open(const char* file_path, char** out_error) {
    if (!file_path || !*file_path) {
        set_error(out_error, "压缩文件路径为空");
        return nullptr;
    }
    FILE* f = std::fopen(file_path, "rb");
    if (!f) {
        set_error(out_error, "无法打开压缩文件");
        return nullptr;
    }
    int bzerr = BZ_OK;
    BZFILE* bz = BZ2_bzReadOpen(&bzerr, f, 0, 0, nullptr, 0);
    if (bzerr != BZ_OK || !bz) {
        std::fclose(f);
        set_error(out_error, "无法初始化 bzip2 解压器");
        return nullptr;
    }
    try {
        auto reader = std::make_unique<OrzenBZ2Reader>();
        reader->file = f;
        reader->bz = bz;
        return reader.release();
    } catch (...) {
        int closeErr = BZ_OK;
        BZ2_bzReadClose(&closeErr, bz);
        std::fclose(f);
        set_error(out_error, "解压器内存分配失败");
        return nullptr;
    }
}

int orzen_bz2_read(OrzenBZ2Reader* reader, void* buffer, int capacity, char** out_error) {
    if (!reader || !reader->bz || !buffer || capacity <= 0) {
        set_error(out_error, "无效的解压参数");
        return -1;
    }
    if (reader->eof) return 0;
    int bzerr = BZ_OK;
    int n = BZ2_bzRead(&bzerr, reader->bz, buffer, capacity);
    if (bzerr == BZ_OK) return n;
    if (bzerr == BZ_STREAM_END) {
        reader->eof = true;
        return n;
    }
    set_error(out_error, "bzip2 解压数据损坏");
    return -1;
}

void orzen_bz2_close(OrzenBZ2Reader* reader) {
    if (!reader) return;
    if (reader->bz) {
        int bzerr = BZ_OK;
        BZ2_bzReadClose(&bzerr, reader->bz);
    }
    if (reader->file) {
        std::fclose(reader->file);
    }
    delete reader;
}
