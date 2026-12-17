# Portable Terraform starter for Loop Cloud managed backing storage & container env.
# Provisions an encrypted, versioned S3 bucket for CAS blobs and outputs
# partial storage settings for ECS, Cloud Run, Kubernetes, or Nomad.

terraform {
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.region
}

variable "region" {
  description = "AWS region for Loop Cloud resources."
  type        = string
  default     = "us-east-1"
}

variable "environment" {
  description = "Deployment environment name (e.g., production, staging)."
  type        = string
  default     = "production"
}

variable "db_url" {
  description = "PostgreSQL connection URL (e.g., postgres://user:pass@host:5432/loop_cloud)."
  type        = string
  sensitive   = true
}

variable "s3_bucket" {
  description = "Globally unique S3 bucket name for Loop Cloud CAS blobs."
  type        = string
}

variable "image_tag" {
  description = "Loop Cloud container image tag."
  type        = string
  default     = "latest"
}

resource "aws_s3_bucket" "loop_cloud_blobs" {
  bucket = var.s3_bucket

  tags = {
    Name        = var.s3_bucket
    Environment = var.environment
    Service     = "loop-cloud"
    ManagedBy   = "terraform"
  }
}

resource "aws_s3_bucket_versioning" "loop_cloud_blobs" {
  bucket = aws_s3_bucket.loop_cloud_blobs.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "loop_cloud_blobs" {
  bucket = aws_s3_bucket.loop_cloud_blobs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "loop_cloud_blobs" {
  bucket = aws_s3_bucket.loop_cloud_blobs.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

output "loop_cloud_blob_store" {
  description = "Value for LOOP_CLOUD_BLOB_STORE."
  value       = "s3://${aws_s3_bucket.loop_cloud_blobs.bucket}"
}

output "container_image" {
  description = "Loop Cloud container image reference."
  value       = "loop-cloud:${var.image_tag}"
}

output "container_env" {
  description = "Environment variable map for your container orchestrator (ECS, Kubernetes, Nomad). Wire LOOP_CLOUD_ADMIN_TOKEN and LOOP_CLOUD_S3_ACCESS_KEY_ID / LOOP_CLOUD_S3_SECRET_ACCESS_KEY from a secrets manager. Protect state: contains the database URL."
  sensitive   = true
  value = {
    LOOP_CLOUD_BIND       = "0.0.0.0:8787"
    LOOP_CLOUD_DATA_DIR   = "/var/lib/loop-cloud"
    LOOP_CLOUD_DB_URL     = var.db_url
    LOOP_CLOUD_BLOB_STORE = "s3://${aws_s3_bucket.loop_cloud_blobs.bucket}"
    LOOP_CLOUD_IMAGE_TAG  = var.image_tag
    LOOP_CLOUD_S3_REGION  = var.region
    LOOP_CLOUD_S3_ENDPOINT = "https://s3.${var.region}.amazonaws.com"
  }
}
