#ifndef ORZEN_ONNX_H
#define ORZEN_ONNX_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct OrzenOrtSession OrzenOrtSession;
typedef struct OrzenOrtTensor OrzenOrtTensor;
typedef struct OrzenOrtKVCache OrzenOrtKVCache;
typedef struct OrzenBZ2Reader OrzenBZ2Reader;

/* Matches ONNX TensorProto.DataType values. */
enum OrzenOrtDataType {
    ORZEN_ORT_FLOAT   = 1,
    ORZEN_ORT_UINT8   = 2,
    ORZEN_ORT_INT8    = 3,
    ORZEN_ORT_INT32   = 6,
    ORZEN_ORT_INT64   = 7,
    ORZEN_ORT_BOOL    = 9,
    ORZEN_ORT_FLOAT16 = 10
};

void orzen_ort_free_string(char* str);

/* Sessions */
OrzenOrtSession* orzen_ort_session_create(
    const char* model_path,
    int threads,
    int use_coreml,
    int opt_level,
    char** out_error
);
void orzen_ort_session_destroy(OrzenOrtSession* session);

int orzen_ort_session_input_count(const OrzenOrtSession* session);
const char* orzen_ort_session_input_name(const OrzenOrtSession* session, int index);
int orzen_ort_session_input_type(const OrzenOrtSession* session, int index);
int orzen_ort_session_input_dims(const OrzenOrtSession* session, int index, int64_t* out_dims, int max_ndims);

int orzen_ort_session_output_count(const OrzenOrtSession* session);
const char* orzen_ort_session_output_name(const OrzenOrtSession* session, int index);
int orzen_ort_session_output_type(const OrzenOrtSession* session, int index);
int orzen_ort_session_output_dims(const OrzenOrtSession* session, int index, int64_t* out_dims, int max_ndims);

/* Tensors */
OrzenOrtTensor* orzen_ort_tensor_create(
    int dtype,
    const int64_t* dims,
    int ndims,
    const void* data,
    size_t byte_len,
    char** out_error
);
void orzen_ort_tensor_destroy(OrzenOrtTensor* tensor);
int orzen_ort_tensor_type(const OrzenOrtTensor* tensor);
int orzen_ort_tensor_ndims(const OrzenOrtTensor* tensor);
int orzen_ort_tensor_dims(const OrzenOrtTensor* tensor, int64_t* out_dims, int max_ndims);
const void* orzen_ort_tensor_data(const OrzenOrtTensor* tensor);
size_t orzen_ort_tensor_byte_len(const OrzenOrtTensor* tensor);

/* Returns argmax along the last axis. For 3D [1, T, V] or 2D [T, V], row_index selects T
 * (negative values count from the end, e.g. -1 for the last row). */
int orzen_ort_tensor_argmax(
    const OrzenOrtTensor* tensor,
    int64_t row_index,
    int64_t* out_index,
    char** out_error
);

/* Preallocated in-place KV cache [1, max_len, kv_heads, head_dim] x (2 * layers). */
OrzenOrtKVCache* orzen_ort_kv_create(
    int layers,
    int64_t max_len,
    int64_t kv_heads,
    int64_t head_dim,
    int dtype,
    char** out_error
);
void orzen_ort_kv_reset(OrzenOrtKVCache* kv);
void orzen_ort_kv_destroy(OrzenOrtKVCache* kv);

/* Runs the session. When kv_cache != NULL, appends the 2*layers cache tensors under kv_in_names
 * and writes back the model's kv_out_names deltas in place starting at kv_start_pos. */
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
);

/* Streaming bzip2 file reader (backed by system libbz2) for safe .tar.bz2 extraction. */
OrzenBZ2Reader* orzen_bz2_open(const char* file_path, char** out_error);
/* Returns bytes read (> 0), 0 on clean EOF, or -1 on error. */
int orzen_bz2_read(OrzenBZ2Reader* reader, void* buffer, int capacity, char** out_error);
void orzen_bz2_close(OrzenBZ2Reader* reader);

#ifdef __cplusplus
}
#endif

#endif /* ORZEN_ONNX_H */
