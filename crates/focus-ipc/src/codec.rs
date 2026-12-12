use serde::de::DeserializeOwned;
use serde::Serialize;
use std::io;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub const MAX_IPC_MESSAGE_BYTES: usize = 2 * 1024 * 1024; // 2 MB

pub async fn read_message<R, T>(reader: &mut R) -> io::Result<T>
where
    R: AsyncReadExt + Unpin,
    T: DeserializeOwned,
{
    let len = reader.read_u32_le().await? as usize;
    if len > MAX_IPC_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("IPC message length {len} exceeds limit of {MAX_IPC_MESSAGE_BYTES}"),
        ));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await?;
    serde_json::from_slice(&buf).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub async fn write_message<W, T>(writer: &mut W, message: &T) -> io::Result<()>
where
    W: AsyncWriteExt + Unpin,
    T: Serialize + ?Sized,
{
    let buf =
        serde_json::to_vec(message).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    if buf.len() > MAX_IPC_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "IPC message length {} exceeds limit of {MAX_IPC_MESSAGE_BYTES}",
                buf.len()
            ),
        ));
    }
    let len = u32::try_from(buf.len()).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    writer.write_u32_le(len).await?;
    writer.write_all(&buf).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{read_message, write_message, MAX_IPC_MESSAGE_BYTES};
    use focus_core::{IpcRequest, IpcResponse, ResponseData};
    use std::io;

    #[tokio::test]
    async fn round_trips_ipc_request_and_response() {
        let req = IpcRequest::AddBlocklist {
            domain: "youtube.com".into(),
            client_ts: 42,
        };
        let mut wire = Vec::new();
        write_message(&mut wire, &req).await.expect("write request");

        let mut reader = &wire[..];
        let decoded_req: IpcRequest = read_message(&mut reader).await.expect("read request");
        assert!(matches!(
            decoded_req,
            IpcRequest::AddBlocklist { domain, client_ts: 42 } if domain == "youtube.com"
        ));

        let resp = IpcResponse::Ok {
            data: ResponseData::Id(7),
        };
        let mut resp_wire = Vec::new();
        write_message(&mut resp_wire, &resp)
            .await
            .expect("write response");

        let mut resp_reader = &resp_wire[..];
        let decoded_resp: IpcResponse = read_message(&mut resp_reader)
            .await
            .expect("read response");
        assert!(matches!(
            decoded_resp,
            IpcResponse::Ok {
                data: ResponseData::Id(7)
            }
        ));

        let err_resp = IpcResponse::Err {
            message: "blocked".into(),
        };
        let mut err_wire = Vec::new();
        write_message(&mut err_wire, &err_resp)
            .await
            .expect("write err response");
        let mut err_reader = &err_wire[..];
        let decoded_err: IpcResponse = read_message(&mut err_reader)
            .await
            .expect("read err response");
        assert!(matches!(
            decoded_err,
            IpcResponse::Err { message } if message == "blocked"
        ));
    }

    #[tokio::test]
    async fn write_message_rejects_oversized_payload_without_writing() {
        let oversized = "a".repeat(MAX_IPC_MESSAGE_BYTES + 1);
        let req = IpcRequest::AddBlocklist {
            domain: oversized,
            client_ts: 0,
        };

        let mut wire = Vec::new();
        let err = write_message(&mut wire, &req)
            .await
            .expect_err("oversized request must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        assert!(
            wire.is_empty(),
            "oversized message must not write any bytes to stream"
        );
    }

    #[tokio::test]
    async fn read_message_rejects_oversized_frame_length() {
        let oversized_len = (MAX_IPC_MESSAGE_BYTES as u32) + 1;
        let wire = oversized_len.to_le_bytes();
        let mut reader = &wire[..];
        let err = read_message::<_, IpcRequest>(&mut reader)
            .await
            .expect_err("oversized frame length must fail");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }
}
